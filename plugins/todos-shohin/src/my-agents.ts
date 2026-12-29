import { readToken, type ShohinPrincipalConfig, type TodosShohinConfig } from "./config.ts";
import type { ShohinCall } from "./shohin-client.ts";

/**
 * Whether `owner` switched this agent on under "My agents" in Shohin, so it may see and change
 * their personal projects while helping them. Only Shohin holds that list, so it is asked each
 * time, and anything but a clear yes is a no.
 */
export async function mayActFor(params: {
  owner: ShohinPrincipalConfig;
  agentId: string;
  config: TodosShohinConfig;
  call: ShohinCall;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}): Promise<boolean> {
  const email = params.config.agents[params.agentId]?.email;
  if (!email) {
    return false;
  }
  try {
    const result = await params.call(readToken(params.owner, params.env), "list_my_agents", {});
    if (!result.ok) {
      throw new Error(result.error);
    }
    const { agents } = result.data as { agents: Array<{ email: string; on: boolean }> };
    return agents.some((agent) => agent.email.toLowerCase() === email && agent.on === true);
  } catch (error) {
    params.warn?.(
      `todos-shohin: can't read "My agents", so ${params.agentId} stays out of personal projects: ${error instanceof Error ? error.message : "error"}`,
    );
    return false;
  }
}
