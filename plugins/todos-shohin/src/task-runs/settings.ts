import type { TodosShohinConfig } from "../config.ts";
import { isRecord } from "./starts-client.ts";

// Settings are read on every pass, so a switch takes effect without a restart. Who may use this is
// not a plugin setting: it is the `ownTaskRuns` grant that WednesdayAI itself enforces.

const MEMORY_TOOLS = ["unified_recall", "memory_search"];

export type TaskRunSettings = {
  /** The `taskRuns` block exists, so Shohin is told when runs are off. */
  configured: boolean;
  enabled: boolean;
  /** The agent that looks up approved questions. Unset while web research is off. */
  researchAgent?: string;
  /** Read-only memory tools a run may use. */
  memoryTools: string[];
  /** New work an agent takes on a day; unset means no limit. */
  maxPerDay?: number;
  /** Agent id to the people whose own tasks it may work on. */
  peopleByAgent: Map<string, string[]>;
};

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
}

/** `entry` is this plugin's live `plugins.entries` value: `{ config, grants }`. */
export function readTaskRunSettings(entry: unknown, shohin: TodosShohinConfig): TaskRunSettings {
  const config = isRecord(entry) && isRecord(entry.config) ? entry.config.taskRuns : undefined;
  const raw = isRecord(config) ? config : {};
  const grants = isRecord(entry) && isRecord(entry.grants) ? entry.grants.ownTaskRuns : undefined;
  const grant = isRecord(grants) ? grants : {};
  const active = isRecord(entry) && entry.enabled !== false;

  const peopleByAgent = new Map<string, string[]>();
  for (const [person, agents] of Object.entries(isRecord(grant.people) ? grant.people : {})) {
    for (const agentId of strings(agents)) {
      // Both need their own Shohin member: the agent to act, the person to be recognised.
      if (shohin.agents[agentId] && shohin.people[person]) {
        peopleByAgent.set(agentId, [...(peopleByAgent.get(agentId) ?? []), person]);
      }
    }
  }
  const researchAgent = raw.web === true ? strings(grant.sealedAgents)[0] : undefined;
  return {
    configured: isRecord(config),
    enabled: active && raw.enabled === true && peopleByAgent.size > 0,
    ...(researchAgent ? { researchAgent } : {}),
    memoryTools: strings(raw.memoryTools).filter((name) => MEMORY_TOOLS.includes(name)),
    ...(typeof raw.maxPerDay === "number" && raw.maxPerDay >= 1
      ? { maxPerDay: Math.floor(raw.maxPerDay) }
      : {}),
    peopleByAgent,
  };
}
