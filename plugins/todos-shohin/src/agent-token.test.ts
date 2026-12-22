import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAgentToken } from "./agent-token.ts";
import { parseTodosShohinConfig } from "./config.ts";

const NEW_TOKEN = "shn_newtokenvalue";
const EVELYN = {
  id: "m-evelyn",
  name: "Evelyn",
  address: "evelyn@ai.shohin.invalid",
  active: true,
  tokens: [] as Array<{ id: string }>,
};

const baseConfig = {
  baseUrl: "https://shohin.test",
  service: { email: "wednesdayai@ai.shohin.invalid", tokenEnv: "SHOHIN_TOKEN_SERVICE" },
  agents: { main: { email: "monday@ai.shohin.invalid", tokenEnv: "SHOHIN_TOKEN_MAIN" } },
};

let dir: string;
let envPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "todos-shohin-"));
  envPath = join(dir, ".env");
  writeFileSync(envPath, "OTHER=keep\nSHOHIN_TOKEN_MAIN=shn_main", { mode: 0o640 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(
  options: {
    config?: Record<string, unknown>;
    members?: unknown[];
    list?: Record<string, unknown>;
    issue?: () => Response;
    env?: NodeJS.ProcessEnv;
    saveConfig?: () => Promise<void>;
  } = {},
) {
  const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
  const saved: Array<{ agentId: string; entry: unknown }> = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push({
      url: input,
      auth: new Headers(init.headers).get("authorization"),
      body,
    });
    if (input.endsWith("/tokens")) {
      return (
        options.issue?.() ??
        Response.json({ token: NEW_TOKEN, record: { id: "t-new", scope: "read-write" } })
      );
    }
    const params = body.params as { name: string };
    const envelope =
      params.name === "list_ai_members"
        ? (options.list ?? { success: true, data: options.members ?? [EVELYN] })
        : { success: true, data: {} };
    return Response.json({
      result: { content: [{ type: "text", text: JSON.stringify(envelope) }] },
    });
  }) as unknown as typeof fetch;
  const run = (args: { agentId?: string; managerId?: string; member?: string } = {}) =>
    setAgentToken({
      agentId: args.agentId ?? "legal-specialist",
      managerId: args.managerId ?? "main",
      ...("member" in args ? { member: args.member } : { member: "Evelyn" }),
      agentIds: ["main", "legal-specialist"],
      config: parseTodosShohinConfig(options.config ?? baseConfig),
      env: options.env ?? { SHOHIN_TOKEN_MAIN: "shn_main" },
      envPath,
      fetchImpl,
      saveAgent: async (agentId, entry) => {
        await options.saveConfig?.();
        saved.push({ agentId, entry });
      },
    });
  const issued = () => requests.filter((request) => request.url.endsWith("/tokens"));
  const tool = (name: string) =>
    requests.filter((request) => (request.body.params as { name?: string })?.name === name);
  return { run, requests, saved, issued, tool };
}

describe("setAgentToken", () => {
  it("stores a new agent's token and config without returning the token", async () => {
    const { run, saved, issued } = setup();
    const result = await run();

    expect(readFileSync(envPath, "utf8")).toBe(
      `OTHER=keep\nSHOHIN_TOKEN_MAIN=shn_main\nSHOHIN_TOKEN_LEGAL_SPECIALIST=${NEW_TOKEN}\n`,
    );
    expect(saved).toEqual([
      {
        agentId: "legal-specialist",
        entry: { email: EVELYN.address, tokenEnv: "SHOHIN_TOKEN_LEGAL_SPECIALIST" },
      },
    ]);
    expect(issued()).toMatchObject([
      { url: "https://shohin.test/api/mcp/ai-members/m-evelyn/tokens", auth: "Bearer shn_main" },
    ]);
    expect(result).toEqual({
      name: "Evelyn",
      tokenEnv: "SHOHIN_TOKEN_LEGAL_SPECIALIST",
      olderTokenIds: [],
    });
  });

  it("makes the env file private", async () => {
    await setup().run();
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
  });

  it("writes through a linked env file instead of replacing the link", async () => {
    const real = join(dir, "real.env");
    writeFileSync(real, "OTHER=keep\n");
    rmSync(envPath);
    symlinkSync(real, envPath);
    await setup().run();
    expect(readFileSync(real, "utf8")).toContain(NEW_TOKEN);
  });

  it("replaces a configured agent's token and reports the older ones", async () => {
    writeFileSync(envPath, "export EVELYN_KEY=shn_old\nOTHER=keep\nEVELYN_KEY=shn_older\n");
    const { run, saved } = setup({
      config: {
        ...baseConfig,
        agents: {
          ...baseConfig.agents,
          "legal-specialist": { email: EVELYN.address, tokenEnv: "EVELYN_KEY" },
        },
      },
      members: [{ ...EVELYN, tokens: [{ id: "t-old" }] }],
      env: { SHOHIN_TOKEN_MAIN: "shn_main", EVELYN_KEY: "shn_older" },
    });
    const result = await run({ member: undefined });

    expect(readFileSync(envPath, "utf8")).toBe(`OTHER=keep\nEVELYN_KEY=${NEW_TOKEN}\n`);
    expect(saved).toEqual([]);
    expect(result.olderTokenIds).toEqual(["t-old"]);
  });

  it.each([
    ["an unknown agent", { agentId: "nobody" }, {}, /unknown agent/],
    ["a manager without its own member", { managerId: "legal-specialist" }, {}, /manager/],
    ["a new agent with no member named", { member: undefined }, {}, /--member/],
    ["a member Shohin doesn't have", { member: "Nobody" }, {}, /no AI member/],
    [
      "a name two members share",
      {},
      { members: [EVELYN, { ...EVELYN, id: "m2", address: "evelyn-2@ai.shohin.invalid" }] },
      /more than one/,
    ],
    ["an inactive member", {}, { members: [{ ...EVELYN, active: false }] }, /deactivated/],
    [
      "the service member",
      {},
      { members: [{ ...EVELYN, address: "wednesdayai@ai.shohin.invalid" }] },
      /ambiguous/,
    ],
    [
      "an env var another member uses",
      {},
      {
        config: {
          ...baseConfig,
          service: { ...baseConfig.service, tokenEnv: "SHOHIN_TOKEN_LEGAL_SPECIALIST" },
        },
      },
      /already used/,
    ],
    [
      "an env var set outside the env file",
      {},
      { env: { SHOHIN_TOKEN_MAIN: "shn_main", SHOHIN_TOKEN_LEGAL_SPECIALIST: "x" } },
      /different value/,
    ],
    [
      "an env var whose running value differs from the env file",
      { agentId: "main", managerId: "helper", member: undefined },
      {
        config: {
          ...baseConfig,
          agents: {
            ...baseConfig.agents,
            helper: { email: "helper@ai.shohin.invalid", tokenEnv: "HELPER" },
          },
        },
        members: [{ ...EVELYN, address: "monday@ai.shohin.invalid" }],
        env: { SHOHIN_TOKEN_MAIN: "shn_inherited", HELPER: "shn_helper" },
      },
      /different value/,
    ],
    [
      "moving a configured agent to another member",
      { agentId: "main", managerId: "main", member: "Evelyn" },
      {},
      /already acts as monday@/,
    ],
  ])("refuses %s before making a token", async (_label, args, options, message) => {
    const before = readFileSync(envPath, "utf8");
    const { run, issued, saved } = setup(options);
    await expect(run(args)).rejects.toThrow(message);
    expect(issued()).toEqual([]);
    expect(saved).toEqual([]);
    expect(readFileSync(envPath, "utf8")).toBe(before);
  });

  it("says when the manager's member can't manage AI members", async () => {
    const { run } = setup({ list: { success: false, error: "Tool list_ai_members not found" } });
    await expect(run()).rejects.toThrow(/main can't manage AI members.*not found/);
  });

  it("reports a refused token request", async () => {
    const { run } = setup({ issue: () => Response.json({ error: "Forbidden" }, { status: 403 }) });
    await expect(run()).rejects.toThrow(/HTTP 403/);
  });

  it("refuses an answer that isn't a token, without repeating it", async () => {
    const { run } = setup({
      issue: () => Response.json({ token: "shn_a\nEVIL=1", record: { id: "t-new" } }),
    });
    const error = await run().catch((caught: unknown) => caught);
    expect(String(error)).toMatch(/no usable token/);
    expect(String(error)).not.toContain("EVIL");
    expect(readFileSync(envPath, "utf8")).not.toContain("EVIL");
  });

  it("revokes the new token when it can't be stored", async () => {
    const { run, tool } = setup();
    rmSync(envPath, { force: true });
    mkdirSync(envPath);
    await expect(run()).rejects.toThrow(/could not write/);
    expect(tool("revoke_ai_member_token")).toMatchObject([
      { body: { params: { arguments: { memberId: "m-evelyn", tokenId: "t-new" } } } },
    ]);
  });

  it("keeps both tokens when two agents are set at the same time", async () => {
    const helper = { ...EVELYN, id: "m-main", name: "Monday", address: "monday@ai.shohin.invalid" };
    await Promise.all([
      setup().run(),
      setup({ members: [helper] }).run({ agentId: "main", member: undefined }),
    ]);
    expect(readFileSync(envPath, "utf8").match(new RegExp(NEW_TOKEN, "g"))).toHaveLength(2);
  });

  it("says the token is stored when only the config could not be saved", async () => {
    const { run } = setup({ saveConfig: () => Promise.reject(new Error("read-only")) });
    await expect(run()).rejects.toThrow(/token is stored.*read-only/s);
    expect(readFileSync(envPath, "utf8")).toContain(NEW_TOKEN);
  });
});
