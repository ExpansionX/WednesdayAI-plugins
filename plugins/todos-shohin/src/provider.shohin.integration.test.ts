import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { runTodoProviderConformance } from "wednesdayai/plugin-sdk/testing";
import { parseTodosShohinConfig } from "./config.ts";
import { createShohinTodoProvider } from "./provider.ts";
import { createShohinCall } from "./shohin-client.ts";

// ADR 2712 conformance against a running Shohin (not mocked): every makeProvider() provisions
// a fresh organization with `prisma/seed-ci.ts`, so each case starts empty, and adds the
// service member and one agent ("ops") as AI members. The agent "main" has no member.
//   SHOHIN_CONFORMANCE_URL  base URL of a Shohin dev/test server (e.g. http://localhost:3999)
//   SHOHIN_CONFORMANCE_DIR  that server's checkout (runs seed-ci there)
//   SHOHIN_CONFORMANCE_DATABASE_URL  the server's DATABASE_URL (a test database)
const baseUrl = process.env.SHOHIN_CONFORMANCE_URL;
const shohinDir = process.env.SHOHIN_CONFORMANCE_DIR;
const databaseUrl = process.env.SHOHIN_CONFORMANCE_DATABASE_URL;

type Provisioned = {
  members: Array<{ id: string; email: string; token: string }>;
};

// seed-ci makes people only; AI members come from the same code Shohin's settings page uses.
const ADD_AI_MEMBERS = `
import { PrismaClient } from "@prisma/client";
import { createAiMember } from "./lib/ai-members";
import { newMcpTokenSecret } from "./lib/mcp/token-secret";
const [organizationId, ...names] = process.argv.slice(-3);
(async () => {
  const db = new PrismaClient();
  const members = [];
  for (const name of names) {
    const { id, email } = await createAiMember(db, { organizationId }, name);
    const { token, tokenPrefix, tokenHash } = newMcpTokenSecret();
    await db.mcpApiToken.create({
      data: { userId: id, organizationId, kind: "user", name, scope: "read-write", tokenPrefix, tokenHash },
    });
    members.push({ id, email, token });
  }
  await db.$disconnect();
  console.log(JSON.stringify(members));
})();
`;

function shohinScript(args: string[]): string {
  return execFileSync("npx", ["tsx", ...args], {
    cwd: shohinDir,
    env: {
      ...process.env,
      SHOHIN_ALLOW_TEST_PROVISIONING: "1",
      DATABASE_URL: databaseUrl,
      NODE_ENV: "test",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function provision(): { env: NodeJS.ProcessEnv; emails: Record<string, string> } {
  const run = randomUUID().slice(0, 8);
  const alice = `alice-${run}@example.test`;
  const bob = `bob-${run}@example.test`;
  const seeded = JSON.parse(
    shohinScript([
      "prisma/seed-ci.ts",
      "--org",
      `todos-shohin conformance ${run}`,
      "--user",
      alice,
      "--user",
      bob,
    ]),
  ) as Provisioned & { organization: { id: string } };
  const [service, ops] = JSON.parse(
    shohinScript(["-e", ADD_AI_MEMBERS, seeded.organization.id, `Service ${run}`, `Ops ${run}`]),
  ) as Provisioned["members"];
  if (!service || !ops) {
    throw new Error("Shohin did not create the AI members");
  }
  const tokenOf = (email: string) => {
    const member = seeded.members.find((entry) => entry.email === email);
    if (!member) {
      throw new Error(`seed-ci did not return ${email}`);
    }
    return member.token;
  };
  return {
    emails: { service: service.email, ops: ops.email, alice, bob },
    env: {
      SHOHIN_SVC: service.token,
      SHOHIN_OPS: ops.token,
      SHOHIN_ALICE: tokenOf(alice),
      SHOHIN_BOB: tokenOf(bob),
    },
  };
}

if (baseUrl && shohinDir && databaseUrl) {
  // Each case provisions an organization and drives Shohin over HTTP (the limit case makes 205 tasks).
  vi.setConfig({ testTimeout: 600_000, hookTimeout: 120_000 });
  const makeProvider = async () => {
    const { env, emails } = provision();
    const config = parseTodosShohinConfig({
      baseUrl,
      service: { email: emails.service, tokenEnv: "SHOHIN_SVC" },
      people: {
        alice: { email: emails.alice, tokenEnv: "SHOHIN_ALICE" },
        bob: { email: emails.bob, tokenEnv: "SHOHIN_BOB" },
      },
      agents: { ops: { email: emails.ops, tokenEnv: "SHOHIN_OPS" } },
    });
    return createShohinTodoProvider({
      config,
      call: createShohinCall({ baseUrl, timeoutMs: 60_000 }),
      env,
    });
  };
  runTodoProviderConformance("todos-shohin (live Shohin)", makeProvider);

  describe("todos-shohin agents (live Shohin)", () => {
    it("keeps the person as owner while the agent creates, edits, notes and holds the task", async () => {
      const provider = await makeProvider();
      const ops = { kind: "agent" as const, id: "ops" };
      const project = await provider
        .forAuthor(ops)
        .createProject({ name: "House", ownerPerson: "alice" });
      expect(project.ownerPerson).toBe("alice");
      const { todo } = await provider.create({
        title: "Call the plumber",
        status: "todo",
        priority: "medium",
        ownerPerson: "alice",
        assigneeAgent: "ops",
        projectId: project.id,
        tags: [],
        links: [],
        createdBy: ops,
      });
      expect(todo).toMatchObject({ ownerPerson: "alice", assigneeAgent: "ops", createdBy: ops });
      const edited = await provider.forAuthor(ops).update(todo.id, { status: "in_review" });
      expect(edited).toMatchObject({ status: "in_review", ownerPerson: "alice" });
      expect((await provider.addNote(todo.id, { author: ops, text: "Booked" }))?.author).toEqual(
        ops,
      );
      const mine = await provider.list({
        visibility: { ownerPerson: "alice", assigneePerson: "alice", unownedAssigneeAgent: "ops" },
        assigneeAgent: "ops",
      });
      expect(mine.items.map((item) => item.id)).toEqual([todo.id]);
      const alice = { kind: "person" as const, id: "alice" };
      const done = await provider.forAuthor(alice).update(todo.id, { status: "done" });
      expect(done?.status).toBe("done");
    });

    it("shows an agent with no person only the unowned tasks it holds", async () => {
      const provider = await makeProvider();
      const base = { status: "todo", priority: "medium", tags: [], links: [] } as const;
      const make = (agent: string, ownerPerson: string | null) =>
        provider.create({
          ...base,
          tags: [],
          links: [],
          title: `${agent} for ${ownerPerson}`,
          ownerPerson,
          assigneeAgent: agent,
          createdBy: { kind: "agent", id: agent },
        });
      const own = await make("ops", null);
      await make("ops", "alice");
      const named = await make("main", null);
      const seen = async (agent: string) =>
        (await provider.list({ visibility: { unownedAssigneeAgent: agent } })).items.map(
          (item) => item.id,
        );
      expect(await seen("ops")).toEqual([own.todo.id]);
      expect(await seen("main")).toEqual([named.todo.id]);
    });
  });
} else {
  describe("todos-shohin (live Shohin)", () => {
    it.skip("needs SHOHIN_CONFORMANCE_URL, SHOHIN_CONFORMANCE_DIR and SHOHIN_CONFORMANCE_DATABASE_URL", () => {});
  });
}
