import type { OpenClawPluginToolContext } from "wednesdayai/plugin-sdk";
import type { ShohinPrincipalConfig, TodosShohinConfig } from "./config.ts";

/**
 * The agent of this turn when `named` lists it and it has its own member. What it reads is for the
 * organization, so not in a group, and not for someone who isn't in `people`. A run that nobody
 * sent, such as a scheduled meeting, has no sender at all.
 */
export function namedAgent(
  config: TodosShohinConfig,
  named: string[] | undefined,
  ctx: OpenClawPluginToolContext,
): { agentId: string; self: ShohinPrincipalConfig; helped?: string; direct: boolean } | undefined {
  const agentId = ctx.runtimeIdentity?.agentId ?? ctx.agentId;
  const self = agentId ? config.agents[agentId] : undefined;
  if (!agentId || !self || !named?.includes(agentId)) {
    return undefined;
  }
  const person = ctx.runtimeIdentity?.canonicalIdentity ?? ctx.canonicalIdentity;
  const helped = person && Object.hasOwn(config.people, person) ? person : undefined;
  const peerKind = ctx.runtimeIdentity?.peerKind;
  if ((peerKind && peerKind !== "direct") || (!helped && (person || ctx.requesterSenderId))) {
    return undefined;
  }
  return { agentId, self, ...(helped ? { helped } : {}), direct: peerKind === "direct" };
}
