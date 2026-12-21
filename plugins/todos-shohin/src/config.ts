// Plugin config for todos-shohin. Tokens are never in config: each principal names the env var
// that holds its `shn_` user token, read on every call
// (the gateway loads .env at start, so a token changed there takes effect after a restart).

export type ShohinPrincipalConfig = { email: string; tokenEnv: string };

export type TodosShohinConfig = {
  baseUrl: string;
  service: ShohinPrincipalConfig;
  people: Record<string, ShohinPrincipalConfig>;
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

export function parseTodosShohinConfig(raw: unknown): TodosShohinConfig {
  if (!isRecord(raw) || typeof raw.baseUrl !== "string") {
    throw new Error("todos-shohin: config.baseUrl (https URL) is required");
  }
  checkBaseUrl(raw.baseUrl);
  const service = principal(raw.service, "config.service");
  const people: Record<string, ShohinPrincipalConfig> = {};
  if (raw.people !== undefined) {
    if (!isRecord(raw.people)) {
      throw new Error("todos-shohin: config.people must be an object keyed by person");
    }
    for (const [person, value] of Object.entries(raw.people)) {
      if (!person.trim()) {
        throw new Error("todos-shohin: config.people has an empty person key");
      }
      people[person] = principal(value, `config.people.${person}`);
      if (people[person].email === service.email) {
        throw new Error(
          `todos-shohin: config.people.${person} uses the service member's email; ownership would be ambiguous`,
        );
      }
      const other = Object.keys(people).find(
        (key) => key !== person && people[key].email === people[person].email,
      );
      if (other !== undefined) {
        throw new Error(
          `todos-shohin: config.people.${person} and config.people.${other} share an email; ownership would be ambiguous`,
        );
      }
    }
  }
  return {
    baseUrl: raw.baseUrl.replace(/\/+$/, ""),
    service,
    people,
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
