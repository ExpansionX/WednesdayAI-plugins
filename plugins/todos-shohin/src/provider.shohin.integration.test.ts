import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, it, vi } from "vitest";
import { runTodoProviderConformance } from "wednesdayai/plugin-sdk/testing";
import { parseTodosShohinConfig } from "./config.ts";
import { createShohinTodoProvider } from "./provider.ts";
import { createShohinCall } from "./shohin-client.ts";

// ADR 2712 conformance against a running Shohin (not mocked): every makeProvider() provisions
// a fresh organization with `prisma/seed-ci.ts`, so each case starts empty.
//   SHOHIN_CONFORMANCE_URL  base URL of a Shohin dev/test server (e.g. http://localhost:3999)
//   SHOHIN_CONFORMANCE_DIR  that server's checkout (runs seed-ci there)
//   SHOHIN_CONFORMANCE_DATABASE_URL  the server's DATABASE_URL (a test database)
const baseUrl = process.env.SHOHIN_CONFORMANCE_URL;
const shohinDir = process.env.SHOHIN_CONFORMANCE_DIR;
const databaseUrl = process.env.SHOHIN_CONFORMANCE_DATABASE_URL;

type Provisioned = {
  members: Array<{ id: string; email: string; token: string }>;
};

function provision(): { env: NodeJS.ProcessEnv; emails: Record<string, string> } {
  const run = randomUUID().slice(0, 8);
  const emails = {
    service: `svc-${run}@example.test`,
    alice: `alice-${run}@example.test`,
    bob: `bob-${run}@example.test`,
  };
  const out = execFileSync(
    "npx",
    [
      "tsx",
      "prisma/seed-ci.ts",
      "--org",
      `todos-shohin conformance ${run}`,
      "--user",
      emails.service,
      "--user",
      emails.alice,
      "--user",
      emails.bob,
    ],
    {
      cwd: shohinDir,
      env: {
        ...process.env,
        SHOHIN_ALLOW_TEST_PROVISIONING: "1",
        DATABASE_URL: databaseUrl,
        NODE_ENV: "test",
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const provisioned = JSON.parse(out) as Provisioned;
  const tokenOf = (email: string) => {
    const member = provisioned.members.find((entry) => entry.email === email);
    if (!member) {
      throw new Error(`seed-ci did not return ${email}`);
    }
    return member.token;
  };
  return {
    emails,
    env: {
      SHOHIN_SVC: tokenOf(emails.service),
      SHOHIN_ALICE: tokenOf(emails.alice),
      SHOHIN_BOB: tokenOf(emails.bob),
    },
  };
}

if (baseUrl && shohinDir && databaseUrl) {
  // Each case provisions an organization and drives Shohin over HTTP (the limit case makes 205 tasks).
  vi.setConfig({ testTimeout: 600_000, hookTimeout: 120_000 });
  runTodoProviderConformance("todos-shohin (live Shohin)", async () => {
    const { env, emails } = provision();
    const config = parseTodosShohinConfig({
      baseUrl,
      service: { email: emails.service, tokenEnv: "SHOHIN_SVC" },
      people: {
        alice: { email: emails.alice, tokenEnv: "SHOHIN_ALICE" },
        bob: { email: emails.bob, tokenEnv: "SHOHIN_BOB" },
      },
    });
    return createShohinTodoProvider({
      config,
      call: createShohinCall({ baseUrl, timeoutMs: 60_000 }),
      env,
    });
  });
} else {
  describe("todos-shohin (live Shohin)", () => {
    it.skip("needs SHOHIN_CONFORMANCE_URL, SHOHIN_CONFORMANCE_DIR and SHOHIN_CONFORMANCE_DATABASE_URL", () => {});
  });
}
