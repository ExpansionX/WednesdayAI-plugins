import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runTodoProviderConformance } from "wednesdayai/plugin-sdk/testing";
import { parseTodosShohinConfig } from "./config.ts";
import { createPlanningTool } from "./planning.ts";
import { createShohinTodoProvider } from "./provider.ts";
import { createShohinCall } from "./shohin-client.ts";
import { createShowWorkTool } from "./show-work.ts";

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
const [organizationId, ownerId, ...names] = process.argv.slice(-4);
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
  // What a person's switch under "My agents" saves: alice lets the last one, ops, in.
  await db.personalAgent.create({ data: { ownerId, agentId: members.at(-1).id } });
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
  const memberOf = (email: string) => {
    const member = seeded.members.find((entry) => entry.email === email);
    if (!member) {
      throw new Error(`seed-ci did not return ${email}`);
    }
    return member;
  };
  const [service, ops] = JSON.parse(
    shohinScript([
      "-e",
      ADD_AI_MEMBERS,
      seeded.organization.id,
      memberOf(alice).id,
      `Service ${run}`,
      `Ops ${run}`,
    ]),
  ) as Provisioned["members"];
  if (!service || !ops) {
    throw new Error("Shohin did not create the AI members");
  }
  return {
    emails: { service: service.email, ops: ops.email, alice, bob },
    env: {
      SHOHIN_SVC: service.token,
      SHOHIN_OPS: ops.token,
      SHOHIN_ALICE: memberOf(alice).token,
      SHOHIN_BOB: memberOf(bob).token,
    },
  };
}

if (baseUrl && shohinDir && databaseUrl) {
  // Each case provisions an organization and drives Shohin over HTTP (the limit case makes 205 tasks).
  vi.setConfig({ testTimeout: 600_000, hookTimeout: 120_000 });
  const makeProvider = async () => (await makeOrg()).provider;
  const makeOrg = async () => {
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
    const call = createShohinCall({ baseUrl, timeoutMs: 60_000 });
    return { env, config, call, provider: createShohinTodoProvider({ config, call, env }) };
  };
  // The suite writes as the operator, so as the service member, and Shohin never lets an AI member
  // finish its own work (its ADR-0032). Alice signs that work off.
  runTodoProviderConformance("todos-shohin (live Shohin)", async () => {
    const provider = await makeProvider();
    const alice = provider.forAuthor({ kind: "person", id: "alice" });
    return {
      ...provider,
      update: (id, patch) => (patch.status === "done" ? alice : provider).update(id, patch),
      async create(input) {
        const made = await provider.create(input);
        const checked =
          input.status === "done" ? await alice.update(made.todo.id, { status: "done" }) : null;
        return checked ? { ...made, todo: checked } : made;
      },
    };
  });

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

    it("puts an agent's task without a project in the person's Inbox, to keep or dismiss", async () => {
      const { provider } = await makeOrg();
      const suggest = (title: string) =>
        provider.create({
          title,
          status: "backlog",
          priority: "medium",
          ownerPerson: "alice",
          assigneeAgent: "ops",
          tags: ["suggested"],
          links: [{ kind: "session", ref: "s1" }],
          createdBy: { kind: "agent", id: "ops" },
          idempotencyKey: title,
        });
      const first = await suggest("Keep me");
      expect(first.created).toBe(true);
      expect(await suggest("Keep me")).toMatchObject({
        created: false,
        todo: { id: first.todo.id },
      });
      const second = await suggest("Dismiss me");

      const visibility = { ownerPerson: "alice", assigneePerson: "alice" };
      const query = { visibility, statuses: ["backlog" as const], tag: "suggested" };
      expect((await provider.list({ visibility: { all: true } })).items).toEqual([]);
      const helper = provider.forPersonal({ person: "alice", agentId: "ops" })!;
      expect((await helper.list(query)).items).toEqual([]);
      const hers = provider.forPersonal({ person: "alice" })!;
      const listed = (await hers.list(query)).items;
      expect(listed.map((item) => item.title).toSorted()).toEqual(["Dismiss me", "Keep me"]);
      expect(listed[0]).toMatchObject({ personal: true, tags: ["suggested"], status: "backlog" });

      const alice = hers.forAuthor({ kind: "person", id: "alice" });
      const kept = await alice.update(first.todo.id, { status: "todo", tags: [] });
      const home = (await hers.listProjects(visibility)).find((project) => "personal" in project);
      expect(kept).toMatchObject({ status: "todo", tags: [], personal: true, projectId: home?.id });
      const gone = await alice.update(second.todo.id, { status: "cancelled" });
      expect(gone?.status).toBe("cancelled");
    });

    it("lists and saves on after someone deletes the default project in Shohin", async () => {
      const { env, config, call, provider } = await makeOrg();
      const everything = { visibility: { all: true as const } };
      expect((await provider.list(everything)).items).toEqual([]);
      const site = await provider.createProject({ name: "Site", ownerPerson: "alice" });
      const projects = await call(env.SHOHIN_ALICE ?? "", "list_projects", {});
      const old = projects.ok
        ? (projects.data as Array<{ id: string; name: string }>).find(
            (project) => project.name === "WednesdayAI tasks",
          )
        : undefined;
      expect(old).toBeDefined();
      expect(
        await call(env.SHOHIN_ALICE ?? "", "delete_project", { projectId: old!.id }),
      ).toMatchObject({ ok: true });

      // The id is kept for the life of the gateway, so this is the one after a restart.
      const restarted = createShohinTodoProvider({ config, call, env });
      const base = {
        status: "todo" as const,
        priority: "medium" as const,
        ownerPerson: "alice",
        tags: [],
        links: [],
        createdBy: { kind: "person" as const, id: "alice" },
      };
      const { todo } = await restarted.create({ ...base, title: "Ship it", projectId: site.id });
      const { todo: own } = await restarted.create({ ...base, title: "Ring the bank" });
      const { todo: result } = await restarted.create({
        ...base,
        title: "Morning report",
        status: "in_review",
        assigneePerson: "alice",
        tags: ["automation"],
        createdBy: { kind: "operator" },
      });
      expect(result).toMatchObject({ status: "in_review", personal: true, ownerPerson: "alice" });
      const shared = (await restarted.list(everything)).items;
      expect(shared).toMatchObject([{ id: todo.id, projectId: site.id }]);
      const hers = await restarted.forPersonal({ person: "alice" })!.list(everything);
      expect(hers.items.map((item) => item.id).toSorted()).toEqual(
        [todo.id, own.id, result.id].toSorted(),
      );
    });

    it("shows a person's personal project to them and the agent they let in, and nobody else", async () => {
      const { env, call, provider } = await makeOrg();
      const made = await call(env.SHOHIN_ALICE ?? "", "create_project", {
        name: "Home",
        kind: "personal",
      });
      if (!made.ok) {
        throw new Error(made.error);
      }
      const home = (made.data as { id: string }).id;
      const ops = { kind: "agent" as const, id: "ops" };
      const view = provider.forPersonal({ person: "alice", agentId: "ops" });
      if (!view) {
        throw new Error("alice has a personal view");
      }
      expect(await view.getProject(home)).toMatchObject({ name: "Home", personal: true });
      const base = { status: "todo", priority: "medium", ownerPerson: "alice" } as const;
      const { todo } = await view.create({
        ...base,
        title: "Book the dentist",
        projectId: home,
        tags: [],
        links: [],
        createdBy: ops,
      });
      expect(todo).toMatchObject({ personal: true, ownerPerson: "alice", projectId: home });
      const site = await view.forAuthor(ops).createProject({ name: "Site", ownerPerson: "alice" });
      const { todo: shared } = await view.create({
        ...base,
        title: "Ship it",
        projectId: site.id,
        tags: [],
        links: [],
        createdBy: ops,
      });
      expect(shared).not.toHaveProperty("personal");
      const ids = async (from: typeof view, personal?: boolean) =>
        (
          await from.list({
            visibility: { all: true },
            ...(personal === undefined ? {} : { personal }),
          })
        ).items
          .map((item) => item.id)
          .toSorted();
      expect(await ids(view)).toEqual([todo.id, shared.id].toSorted());
      expect(await ids(view, true)).toEqual([todo.id]);
      expect(await ids(view, false)).toEqual([shared.id]);
      expect(await view.forAuthor(ops).update(todo.id, { status: "done" })).toMatchObject({
        status: "done",
        personal: true,
      });
      expect((await view.addNote(todo.id, { author: ops, text: "Booked" }))?.author).toEqual(ops);
      await expect(
        view.forAuthor(ops).update(shared.id, { projectId: home }),
      ).rejects.toMatchObject({ code: "invalid-input" });

      const bob = provider.forPersonal({ person: "bob" });
      for (const other of [provider, bob!]) {
        expect(await ids(other)).toEqual([shared.id]);
        expect(await other.get(todo.id)).toBeNull();
        expect(await other.getProject(home)).toBeNull();
      }

      // Bob never switched ops on, so ops stays out of his.
      const his = await call(env.SHOHIN_BOB ?? "", "create_project", {
        name: "Shed",
        kind: "personal",
      });
      if (!his.ok) {
        throw new Error(his.error);
      }
      const shed = (his.data as { id: string }).id;
      expect(await bob!.getProject(shed)).toMatchObject({ personal: true });
      const opsForBob = provider.forPersonal({ person: "bob", agentId: "ops" });
      expect(await opsForBob!.getProject(shed)).toBeNull();
    });

    it("lets the person move a task to work and back, never their agent", async () => {
      const { provider } = await makeOrg();
      const alice = { kind: "person" as const, id: "alice" };
      const ops = { kind: "agent" as const, id: "ops" };
      const site = await provider
        .forAuthor(alice)
        .createProject({ name: "Site", ownerPerson: "alice" });
      const view = provider.forPersonal({ person: "alice" });
      const opsView = provider.forPersonal({ person: "alice", agentId: "ops" });
      if (!view || !opsView) {
        throw new Error("alice has a personal view, and she let ops in");
      }
      const projects = await view.listProjects({ ownerPerson: "alice" });
      expect(projects.find((project) => project.id === site.id)).toMatchObject({
        companyName: null,
      });
      // Shohin makes everyone one marked default personal project (its ADR-0029).
      const homes = projects.filter((project) => "isDefault" in project);
      expect(homes).toMatchObject([{ name: "Personal", personal: true }]);
      const home = homes[0]!.id;
      const { todo } = await view.create({
        title: "Compare quotes",
        status: "todo",
        priority: "medium",
        ownerPerson: "alice",
        projectId: home,
        tags: [],
        links: [],
        createdBy: alice,
      });
      await view.addNote(todo.id, { author: alice, text: "Two so far" });
      await expect(
        opsView.forAuthor(ops).update(todo.id, { projectId: site.id }),
      ).rejects.toMatchObject({ code: "invalid-input" });
      expect(await provider.get(todo.id)).toBeNull();

      const shared = await view.forAuthor(alice).update(todo.id, { projectId: site.id });
      expect(shared).toMatchObject({ projectId: site.id, ownerPerson: "alice" });
      expect(shared).not.toHaveProperty("personal");
      expect(await provider.get(todo.id)).toMatchObject({ projectId: site.id });
      expect((await view.listNotes(todo.id)).map((note) => note.text)).toEqual(["Two so far"]);

      expect(await view.forAuthor(alice).update(todo.id, { projectId: home })).toMatchObject({
        projectId: home,
        personal: true,
      });
      expect(await provider.get(todo.id)).toBeNull();
    });

    it("opens Inbox and Planning tasks, keeps them out of lists, and starts only what Shohin allows", async () => {
      const { env, call, provider } = await makeOrg();
      const alice = { kind: "person" as const, id: "alice" };
      const ops = { kind: "agent" as const, id: "ops" };
      const view = provider.forPersonal({ person: "alice" });
      const opsView = provider.forPersonal({ person: "alice", agentId: "ops" });
      if (!view || !opsView) {
        throw new Error("alice has a personal view, and she let ops in");
      }
      const site = await provider
        .forAuthor(alice)
        .createProject({ name: "Site", ownerPerson: "alice" });
      const make = async (tool: string, args: Record<string, unknown>) => {
        const made = await call(env.SHOHIN_ALICE ?? "", tool, args);
        if (!made.ok) {
          throw new Error(made.error);
        }
        return (made.data as { id: string }).id;
      };
      const planned = await make("create_task", {
        projectId: site.id,
        title: "Choose a printer",
        status: "planning",
      });
      const note = await make("add_to_inbox", { title: "Ring the bank", personal: false });
      const own = await make("add_to_inbox", { title: "Birthday present", personal: true });

      expect(await view.get(planned)).toMatchObject({ status: "backlog", projectId: site.id });
      const seen = await view.get(note);
      expect(seen).toMatchObject({ status: "backlog" });
      expect(seen).not.toHaveProperty("projectId");
      expect(await view.get(own)).toMatchObject({ status: "backlog", personal: true });
      expect(await provider.get(own)).toBeNull();
      expect((await view.list({ visibility: { all: true } })).items).toEqual([]);

      expect(
        await view.forAuthor(alice).update(planned, { title: "Buy a printer", status: "backlog" }),
      ).toMatchObject({ title: "Buy a printer", status: "backlog" });
      await expect(
        view.forAuthor(alice).update(planned, { status: "in_progress" }),
      ).rejects.toMatchObject({
        code: "invalid-input",
        message: expect.stringMatching(/approved plan/),
      });
      await expect(view.forAuthor(alice).update(note, { status: "todo" })).rejects.toMatchObject({
        code: "invalid-input",
        message: expect.stringMatching(/Choose a project first/),
      });
      expect(await opsView.get(own)).toBeNull();
      expect(await opsView.forAuthor(ops).update(own, { title: "Seen" })).toBeNull();

      const plannedNote = await make("add_to_inbox", { title: "Pick a venue", personal: false });
      const toPlanning = await call(env.SHOHIN_ALICE ?? "", "transition_task", {
        taskId: plannedNote,
        status: "planning",
      });
      expect(toPlanning.ok).toBe(true);
      await expect(
        view.forAuthor(alice).update(plannedNote, { status: "todo", projectId: site.id }),
      ).rejects.toMatchObject({ code: "invalid-input" });
      expect(await view.get(plannedNote)).not.toHaveProperty("projectId");

      expect(
        await provider.forAuthor(ops).update(note, { status: "in_progress", projectId: site.id }),
      ).toMatchObject({ status: "in_progress", projectId: site.id });
      expect(await view.forAuthor(alice).update(own, { status: "cancelled" })).toMatchObject({
        status: "cancelled",
        personal: true,
      });
      // Its plan was never approved, so Shohin reopens it into Planning.
      await view.forAuthor(alice).update(planned, { status: "cancelled" });
      expect(await view.forAuthor(alice).update(planned, { status: "todo" })).toMatchObject({
        status: "backlog",
      });
    });

    it("asks for something to look at, and takes a file, a link or a comment", async () => {
      const { env, config, call, provider } = await makeOrg();
      const ops = { kind: "agent" as const, id: "ops" };
      const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "show-work-live-"));
      const png = Buffer.from("89504e470d0a1a0a00", "hex");
      await fs.writeFile(path.join(workspace, "home.png"), png);
      const warn = vi.fn();
      const tool = createShowWorkTool({
        api: {
          logger: { warn },
          runtime: {
            state: { resolveStateDir: () => workspace },
            todos: {
              get: async (_actor: unknown, id: string) => ({ todo: await provider.get(id) }),
              update: (_actor: unknown, id: string, patch: object) =>
                provider.forAuthor(ops).update(id, patch),
            },
          },
        } as never,
        config,
        call,
        ctx: { agentId: "ops", workspaceDir: workspace } as never,
        env,
      });
      const site = await provider
        .forAuthor(ops)
        .createProject({ name: "Site", ownerPerson: "alice" });
      const make = async () =>
        (
          await provider.create({
            title: "Build the home page",
            projectId: site.id,
            status: "in_progress",
            priority: "medium",
            ownerPerson: "alice",
            assigneeAgent: "ops",
            tags: [],
            links: [],
            createdBy: ops,
          })
        ).todo.id;
      const handIn = (id: string) => provider.forAuthor(ops).update(id, { status: "in_review" });
      try {
        expect(await handIn(await make())).toHaveProperty("reminder");
        for (const work of [
          { file: "home.png" },
          { link: "https://example.test/home" },
          { comment: "Done. Open the page to check." },
        ]) {
          const id = await make();
          const result = await tool.execute("c1", { id, ...work } as never);
          expect(result.details).toEqual({ ok: true, added: Object.keys(work) });
          await tool.execute("c2", { id, ...work } as never);
          const thread = await call(env.SHOHIN_OPS ?? "", "list_comments", { taskId: id });
          expect(thread).toMatchObject({ ok: true });
          expect((thread as { data: unknown[] }).data).toHaveLength("comment" in work ? 1 : 0);
          expect(await handIn(id)).not.toHaveProperty("reminder");
        }
        const linked = await provider.forAuthor(ops).update(await make(), {
          status: "in_review",
          links: [{ kind: "url", ref: "home", url: "https://example.test/home" }],
        });
        expect(linked).not.toHaveProperty("reminder");
        expect(warn).not.toHaveBeenCalled();
      } finally {
        await fs.rm(workspace, { recursive: true, force: true });
      }
    });

    it("keeps a meeting record: an epic, a question, its answer and an action item", async () => {
      const { env, config, call } = await makeOrg();
      const alice = env.SHOHIN_ALICE ?? "";
      const byAlice = async (tool: string, args: Record<string, unknown>) => {
        const result = await call(alice, tool, args);
        if (!result.ok) {
          throw new Error(`${tool}: ${result.error}`);
        }
        return result.data as { id: string };
      };
      const tool = createPlanningTool({
        api: { logger: { warn: vi.fn() } } as never,
        config: { ...config, planningAgents: ["ops"] },
        call,
        ctx: { agentId: "ops", canonicalIdentity: "alice" } as never,
        env,
      });
      const run = async (input: object) => {
        const { details } = await tool!.execute("c1", input as never);
        return details as { ok: boolean; id: string } & Record<string, unknown>;
      };
      const work = await byAlice("create_project", { name: "Operations", kind: "internal" });
      const home = await byAlice("create_project", { name: "Home", kind: "personal" });

      const { projects } = (await run({ action: "projects" })) as never as {
        projects: Array<{ name: string }>;
      };
      expect(projects.map(({ name }) => name)).toContain("Operations");
      expect(projects.map(({ name }) => name)).not.toContain("Home");
      expect((await run({ action: "project", projectId: home.id })).ok).toBe(false);

      const newEpic = {
        action: "create_epic",
        projectId: work.id,
        title: "3 January",
        text: "Sum",
      };
      const { id: epicId } = await run(newEpic);
      expect((await run({ ...newEpic, text: "Other" })).id).toBe(epicId);
      expect((await run({ action: "update_epic", epicId, text: "**Summary**" })).ok).toBe(true);

      const question = {
        action: "ask",
        epicId,
        title: "Restart?",
        text: "I recommend yes.",
        options: [{ label: "Yes" }, { label: "No" }],
        dueDate: "2027-01-05",
      };
      const { id: decisionId } = await run(question);
      expect(await run(question)).toMatchObject({ id: decisionId, alreadyThere: true });
      const edit = {
        action: "edit_question",
        decisionId,
        options: [{ label: "Yes" }, { label: "Later" }],
      };
      expect(await run(edit)).toMatchObject({ ok: true });
      await byAlice("decide", { decisionId, answer: "Go ahead" });
      expect(await run({ action: "decisions", epicId })).toMatchObject({
        decisions: [{ status: "decided", latestAnswer: { answer: "Go ahead" } }],
      });
      expect((await run(edit)).ok).toBe(false);
      await byAlice("add_comment", { decisionId, body: "By Friday" });
      expect(await run({ action: "comments", decisionId })).toMatchObject({
        comments: [{ text: "By Friday" }],
      });
      expect((await run({ action: "comment", epicId, text: "Written up" })).ok).toBe(true);

      const action = {
        action: "add_action",
        epicId,
        title: "Trace the gap",
        assignee: "ops",
        dueDate: "2027-01-06",
        links: [{ url: "https://example.test/a", label: "Ticket" }],
      };
      const { id: taskId } = await run(action);
      expect((await run(action)).id).toBe(taskId);
      expect(await run({ action: "epic", epicId })).toMatchObject({
        epic: { text: "**Summary**" },
        actions: [{ id: taskId, status: "todo", assignee: expect.stringContaining("Ops") }],
      });
      expect((await call(alice, "get_task", { taskId })) as object).toMatchObject({
        data: { requestedBy: { email: config.people.alice?.email } },
      });

      // A question on a personal task handed to the agent never reaches the record.
      const own = await byAlice("create_task", {
        projectId: home.id,
        title: "Private",
        assigneeId: (await call(alice, "get_task", { taskId }).then(
          (r) => (r as never as { data: { assignee: { id: string } } }).data.assignee.id,
        )) as string,
      });
      const secret = await byAlice("create_decision", { taskId: own.id, question: "Secret?" });
      const hidden = await run({ action: "decision", decisionId: secret.id });
      expect(hidden.ok).toBe(false);
      expect(JSON.stringify(hidden)).not.toContain("Secret");

      // In a direct chat with alice, who let ops in, the same tool keeps her personal epic too.
      const inChat = createPlanningTool({
        api: { logger: { warn: vi.fn() } } as never,
        config: { ...config, planningAgents: ["ops"] },
        call,
        ctx: {
          agentId: "ops",
          canonicalIdentity: "alice",
          runtimeIdentity: { agentId: "ops", peerKind: "direct" },
        } as never,
        env,
      });
      const chat = async (input: object) =>
        (await inChat!.execute("c1", input as never)).details as { ok: boolean; id: string };
      expect(await chat({ action: "projects" })).toMatchObject({
        projects: expect.arrayContaining([
          expect.objectContaining({ name: "Operations" }),
          expect.objectContaining({ name: "Home", kind: "personal" }),
        ]),
      });
      const mine = await chat({ action: "create_epic", projectId: home.id, title: "Own" });
      const place = { epicId: mine.id };
      expect(await chat({ action: "ask", ...place, title: "Which?" })).toMatchObject({ ok: true });
      expect(await chat({ action: "add_action", ...place, title: "Book" })).toMatchObject({
        ok: true,
      });
      expect(await chat({ action: "comment", ...place, text: "Done" })).toMatchObject({ ok: true });
      expect(await chat({ action: "comments", ...place })).toMatchObject({
        comments: [{ by: "ops", text: "Done" }],
      });
      expect((await run({ action: "epic", ...place })).ok).toBe(false);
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
