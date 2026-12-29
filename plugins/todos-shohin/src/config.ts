// Plugin config for todos-shohin. Tokens are never in config: each principal names the env var
// that holds its `shn_` user token, read on every call
// (the gateway loads .env at start, so a token changed there takes effect after a restart).

export type ShohinPrincipalConfig = { email: string; tokenEnv: string };

/** A person may let some agents see their personal projects while those agents help them. */
export type ShohinPersonConfig = ShohinPrincipalConfig & { personalAgents?: string[] };

export type TodosShohinConfig = {
  baseUrl: string;
  service: ShohinPrincipalConfig;
  people: Record<string, ShohinPersonConfig>;
  /** Agent ids with their own Shohin AI member. An agent not listed acts as the service member. */
  agents: Record<string, ShohinPrincipalConfig>;
  /** Agents that may keep epics and decisions, always as their own member. Unset: none. */
  planningAgents?: string[];
  defaultProjectId?: string;
  timeoutMs?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function principal(value: unknown, where: string): ShohinPrincipalConfig {
  if (!isRecord(value) || typeof value.email !== "string" || typeof value.tokenEnv !== "string") {
    throw new Error(`todos-shohin: ${where} needs { email, tokenEnv }`);
  }
  return { email: value.email.trim().toLowerCase(), tokenEnv: value.tokenEnv };
}

function withPersonalAgents(
  people: Record<string, ShohinPrincipalConfig>,
  raw: unknown,
): Record<string, ShohinPersonConfig> {
  const found: Record<string, ShohinPersonConfig> = people;
  for (const [name, entry] of Object.entries(found)) {
    const agents = isRecord(raw) && isRecord(raw[name]) ? raw[name].personalAgents : undefined;
    if (agents === undefined) {
      continue;
    }
    if (!Array.isArray(agents) || !agents.every((id) => typeof id === "string" && id.trim())) {
      throw new Error(`todos-shohin: config.people.${name}.personalAgents must list agent ids`);
    }
    entry.personalAgents = agents.map((id: string) => id.trim());
  }
  return found;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Tokens travel in the Authorization header, so plain http is allowed only to this machine.
export function checkBaseUrl(baseUrl: string): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("todos-shohin: config.baseUrl is not a valid URL");
  }
  if (url.protocol === "https:") {
    return;
  }
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
    return;
  }
  throw new Error("todos-shohin: config.baseUrl must use https (http only for localhost)");
}

function principals(
  value: unknown,
  key: "people" | "agents",
): Record<string, ShohinPrincipalConfig> {
  // No prototype, so an id such as "constructor" never finds an inherited value.
  const found: Record<string, ShohinPrincipalConfig> = Object.create(null);
  if (value === undefined) {
    return found;
  }
  if (!isRecord(value)) {
    throw new Error(`todos-shohin: config.${key} must be an object keyed by ${KEY_NOUN[key]}`);
  }
  for (const [name, entry] of Object.entries(value)) {
    if (!name.trim()) {
      throw new Error(`todos-shohin: config.${key} has an empty ${KEY_NOUN[key]} key`);
    }
    found[name] = principal(entry, `config.${key}.${name}`);
  }
  return found;
}

const KEY_NOUN = { people: "person", agents: "agent" };

// Members are told apart by email, so one email means one principal.
function requireDistinctEmails(config: Pick<TodosShohinConfig, "service" | "people" | "agents">) {
  const seen = new Map<string, string>();
  for (const key of ["people", "agents"] as const) {
    for (const [name, { email }] of Object.entries(config[key])) {
      const where = `config.${key}.${name}`;
      if (email === config.service.email) {
        throw new Error(
          `todos-shohin: ${where} uses the service member's email; ownership would be ambiguous`,
        );
      }
      const other = seen.get(email);
      if (other !== undefined) {
        throw new Error(
          `todos-shohin: ${where} and ${other} share an email; ownership would be ambiguous`,
        );
      }
      seen.set(email, where);
    }
  }
}

export function parseTodosShohinConfig(raw: unknown): TodosShohinConfig {
  if (!isRecord(raw) || typeof raw.baseUrl !== "string") {
    throw new Error("todos-shohin: config.baseUrl (https URL) is required");
  }
  checkBaseUrl(raw.baseUrl);
  const service = principal(raw.service, "config.service");
  const people = withPersonalAgents(principals(raw.people, "people"), raw.people);
  const agents = principals(raw.agents, "agents");
  requireDistinctEmails({ service, people, agents });
  return {
    baseUrl: raw.baseUrl.replace(/\/+$/, ""),
    service,
    people,
    agents,
    ...(Array.isArray(raw.planningAgents)
      ? {
          planningAgents: raw.planningAgents
            .filter((id): id is string => typeof id === "string")
            .map((id) => id.trim()),
        }
      : {}),
    ...(typeof raw.defaultProjectId === "string" && raw.defaultProjectId.trim()
      ? { defaultProjectId: raw.defaultProjectId.trim() }
      : {}),
    ...(typeof raw.timeoutMs === "number" ? { timeoutMs: raw.timeoutMs } : {}),
  };
}

export function readToken(
  principal: ShohinPrincipalConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const token = env[principal.tokenEnv]?.trim();
  if (!token) {
    throw new Error(
      `todos-shohin: env ${principal.tokenEnv} (token for ${principal.email}) is not set`,
    );
  }
  return token;
}
