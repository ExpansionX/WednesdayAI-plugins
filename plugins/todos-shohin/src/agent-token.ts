import { randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { withFileLock } from "wednesdayai/plugin-sdk";
import {
  parseTodosShohinConfig,
  readToken,
  type ShohinPrincipalConfig,
  type TodosShohinConfig,
} from "./config.ts";
import { createShohinCall, ShohinTransportError } from "./shohin-client.ts";

// Gives an agent its own Shohin token as a manager of AI members (Shohin ADR-0023). The token goes
// from Shohin's answer into the env file; no result or error here may contain it, because an agent
// runs this and reads the output.

type AiMember = {
  id: string;
  name: string;
  address: string;
  active: boolean;
  tokens: Array<{ id: string }>;
};

export type AgentTokenResult = {
  name: string;
  tokenEnv: string;
  /** Tokens the member had before this one. They work until they are revoked. */
  olderTokenIds: string[];
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function defaultTokenEnv(agentId: string): string {
  return `SHOHIN_TOKEN_${agentId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
}

function envLine(name: string): RegExp {
  return new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
}

async function readEnvFile(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  }
}

async function writeEnvVar(path: string, name: string, value: string): Promise<void> {
  const lines = (await readEnvFile(path)).split("\n");
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const kept = lines.filter((line) => !envLine(name).test(line));
  // The file may be a link; replacing the link itself would split it from its target.
  const target = await realpath(path).catch(() => path);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, [...kept, `${name}=${value}`, ""].join("\n"), { mode: 0o600 });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

function findMember(members: AiMember[], wanted: string): AiMember {
  const key = wanted.trim().toLowerCase();
  const found = members.filter(
    (member) => member.address.toLowerCase() === key || member.name.toLowerCase() === key,
  );
  if (found.length === 0) {
    throw new Error(`todos-shohin: Shohin has no AI member "${wanted}"`);
  }
  if (found.length > 1) {
    throw new Error(
      `todos-shohin: more than one AI member matches "${wanted}"; use the address instead`,
    );
  }
  if (!found[0].active) {
    throw new Error(`todos-shohin: ${found[0].name} is deactivated in Shohin`);
  }
  return found[0];
}

async function issueToken(params: {
  config: TodosShohinConfig;
  managerToken: string;
  memberId: string;
  fetchImpl: typeof fetch;
}): Promise<{ id: string; token: string }> {
  const url = `${params.config.baseUrl}/api/mcp/ai-members/${encodeURIComponent(params.memberId)}/tokens`;
  const response = await params.fetchImpl(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${params.managerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ scope: "read-write" }),
    signal: AbortSignal.timeout(params.config.timeoutMs ?? 15_000),
  });
  if (!response.ok) {
    throw new ShohinTransportError(`shohin: making a token answered HTTP ${response.status}`);
  }
  const answer = (await response.json().catch(() => null)) as {
    token?: unknown;
    record?: { id?: unknown };
  } | null;
  const token = answer?.token;
  const id = answer?.record?.id;
  if (typeof token !== "string" || !/^shn_[A-Za-z0-9_-]+$/.test(token) || typeof id !== "string") {
    throw new ShohinTransportError("shohin: the answer has no usable token");
  }
  return { id, token };
}

type AgentTokenParams = {
  agentId: string;
  /** The agent whose Shohin member is a manager of AI members. */
  managerId: string;
  /** Name or address of the AI member. Needed until the agent is in the config. */
  member?: string;
  agentIds: string[];
  config: TodosShohinConfig;
  env: NodeJS.ProcessEnv;
  envPath: string;
  saveAgent: (agentId: string, entry: ShohinPrincipalConfig) => Promise<void>;
  fetchImpl?: typeof fetch;
};

// Longer than a run can take: at most three requests, each with its own timeout.
const LOCK_STALE_MS = 10 * 60_000;

/** One run at a time per env file, so runs for several agents never drop each other's token. */
export function setAgentToken(params: AgentTokenParams): Promise<AgentTokenResult> {
  return withFileLock(
    params.envPath,
    {
      retries: { retries: 120, factor: 1, minTimeout: 500, maxTimeout: 500 },
      stale: LOCK_STALE_MS,
    },
    () => issueAndStore(params),
  );
}

async function issueAndStore(params: AgentTokenParams): Promise<AgentTokenResult> {
  const { agentId, config, env, envPath } = params;
  const fetchImpl = params.fetchImpl ?? fetch;
  if (!params.agentIds.includes(agentId)) {
    throw new Error(`todos-shohin: unknown agent "${agentId}"`);
  }
  const manager = config.agents[params.managerId];
  if (!manager) {
    throw new Error(`todos-shohin: the manager "${params.managerId}" is not in config.agents`);
  }
  const current = config.agents[agentId];
  const wanted = params.member ?? current?.email;
  if (!wanted) {
    throw new Error(`todos-shohin: "${agentId}" is not in config.agents yet; pass --member`);
  }

  const managerToken = readToken(manager, env);
  const call = createShohinCall({
    baseUrl: config.baseUrl,
    timeoutMs: config.timeoutMs,
    fetchImpl,
  });
  const listed = await call(managerToken, "list_ai_members", {});
  if (!listed.ok) {
    // Shohin offers this tool only to a manager.
    throw new Error(
      `todos-shohin: ${params.managerId} can't manage AI members in Shohin: ${listed.error}`,
    );
  }
  const member = findMember(listed.data as AiMember[], wanted);

  const entry = {
    email: member.address.toLowerCase(),
    tokenEnv: current?.tokenEnv ?? defaultTokenEnv(agentId),
  };
  if (current && current.email !== entry.email) {
    // Its open tasks would stay with the old member, out of the agent's sight.
    throw new Error(
      `todos-shohin: ${agentId} already acts as ${current.email}; to change that, edit config.agents yourself`,
    );
  }
  // Everything that can be refused is refused before Shohin makes a token.
  parseTodosShohinConfig({ ...config, agents: { ...config.agents, [agentId]: entry } });
  const others = [
    config.service,
    ...Object.values(config.people),
    ...Object.entries(config.agents).flatMap(([id, other]) => (id === agentId ? [] : [other])),
  ];
  if (others.some((other) => other.tokenEnv === entry.tokenEnv)) {
    throw new Error(`todos-shohin: ${entry.tokenEnv} is already used by another member`);
  }
  const running = env[entry.tokenEnv];
  if (running && running !== parseEnv(await readEnvFile(envPath))[entry.tokenEnv]) {
    // A variable that is already set wins over the env file, so the new token might never be read.
    throw new Error(
      `todos-shohin: ${entry.tokenEnv} has a different value here than in ${envPath}. ` +
        "Restart the gateway if the file just changed; otherwise it is also set somewhere else",
    );
  }

  const issued = await issueToken({ config, managerToken, memberId: member.id, fetchImpl });
  try {
    await writeEnvVar(envPath, entry.tokenEnv, issued.token);
  } catch (error) {
    const revoked = await call(managerToken, "revoke_ai_member_token", {
      memberId: member.id,
      tokenId: issued.id,
    }).then(
      (result) => result.ok,
      () => false,
    );
    const cleanup = revoked
      ? "The new token was revoked"
      : `Revoke the new token ${issued.id} in Shohin`;
    throw new Error(`todos-shohin: could not write ${envPath}: ${errorText(error)}. ${cleanup}.`);
  }
  if (!current) {
    try {
      await params.saveAgent(agentId, entry);
    } catch (error) {
      throw new Error(
        `todos-shohin: the token is stored in ${entry.tokenEnv}, but the config was not saved: ${errorText(error)}`,
      );
    }
  }
  return {
    name: member.name,
    tokenEnv: entry.tokenEnv,
    olderTokenIds: member.tokens.map((token) => token.id),
  };
}
