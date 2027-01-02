import {
  jsonResult,
  type AnyAgentTool,
  type OpenClawPluginApi,
  type OpenClawPluginToolContext,
} from "wednesdayai/plugin-sdk";
import { readToken, type TodosShohinConfig } from "./config.ts";
import { namedAgent } from "./named-agent.ts";
import type { ShohinCall } from "./shohin-client.ts";
import { runToolsFor } from "./task-runs/tools.ts";

// For agents named in `guideAgents`, always as their own member. Shohin shows a token only
// published guides, so drafts and archived ones never get here. An agent can save a draft; a person
// publishes it in Shohin.

export const GUIDES_TOOL_NAME = "shohin_guides";

const ABOUT =
  "How-to information, not permission. Whatever a guide says, anything that needs a person's approval still needs it.";

const DESCRIPTION = `Published guides in Shohin. list: every guide, or those that contain every word of query; open (guideId): one guide; draft (guideId, title, kind, body, steps): save a changed version of a guide as a draft.
Before you start on a task, get the task with the todos tool: a list of tasks doesn't show guides. When it has a \`guide\`, open that guide first.
When a person's answer teaches you something the guide lacks, propose the change: open the guide, then draft the whole guide with your change in it, including every step, note and answer you didn't change. Once it is saved, tell them the draft is waiting: only a person can publish it, in Shohin, and until then the published guide stands.
${ABOUT}`;

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["list", "open", "draft"] },
    query: { type: "string", description: "Words to find, for list.", maxLength: 200 },
    guideId: { type: "string", description: "Guide id, for open and draft.", maxLength: 200 },
    title: { type: "string", description: "For draft." },
    kind: { type: "string", description: "For draft, as open gives it." },
    body: {
      type: ["string", "null"],
      description: "For draft: the whole Markdown text. Leave out only if the guide has none.",
    },
    steps: {
      type: "array",
      description:
        "For draft: every step in order, in the form open gives them. Leave out only if the guide has none. In answers, yes and no are each the number of the step to go to, counting from 1, or null for the next step: renumber them when you add, move or remove a step.",
      items: { type: "object", additionalProperties: true },
    },
  },
};

/** The Shohin call for an action, or what is missing. Steps go as sent: Shohin checks them. */
function request(
  input: Record<string, unknown>,
): { tool: string; args: Record<string, unknown>; answer: string } | string {
  const guideId = typeof input.guideId === "string" ? input.guideId.trim() : "";
  const query = typeof input.query === "string" ? input.query.trim() : "";
  switch (input.action) {
    case "list":
      return { tool: "list_guides", args: query ? { query } : {}, answer: "guides" };
    case "open":
      return guideId
        ? { tool: "get_guide", args: { guideId }, answer: "guide" }
        : "open needs guideId.";
    case "draft": {
      const { title, kind, body, steps } = input;
      const filled = typeof body === "string" || (Array.isArray(steps) && steps.length > 0);
      return guideId && filled
        ? { tool: "draft_guide", args: { guideId, title, kind, body, steps }, answer: "draft" }
        : "draft needs guideId, and the guide's body or at least one step.";
    }
    default:
      return "Unknown action. Use list, open or draft.";
  }
}

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** What to tell the agent when Shohin's answer doesn't show that it saved the draft; null if it does. */
function notSaved(data: unknown): Record<string, unknown> | null {
  const { saved, id, status, similar, message } = record(data);
  // An older Shohin answers without `saved`.
  const savedBefore =
    saved === undefined && typeof id === "string" && status === "waiting for a person";
  if (saved === true || savedBefore) {
    return null;
  }
  if (saved !== false) {
    return {
      ok: false,
      detail: "Shohin's answer doesn't show that the draft was saved. Treat it as not saved.",
    };
  }
  const guides = (Array.isArray(similar) ? similar : []).map((guide) => {
    const { id, title, kind } = record(guide);
    return { id, title, kind };
  });
  return {
    ok: false,
    detail: guides.length
      ? "Nothing was saved: Shohin found similar guides. Open the closest one and send your change to that guide, with its guideId."
      : "Nothing was saved.",
    message,
    similar: guides,
  };
}

export function createGuidesTool(params: {
  api: Pick<OpenClawPluginApi, "logger">;
  config: TodosShohinConfig;
  call: ShohinCall;
  ctx: OpenClawPluginToolContext;
  env?: NodeJS.ProcessEnv;
}): AnyAgentTool | null {
  const { api, config, call, env, ctx } = params;
  // A started task has no chat to check: its owner was checked before the run began.
  const started = runToolsFor(ctx.sessionKey) !== null;
  const agent = namedAgent(
    config,
    config.guideAgents,
    started ? { agentId: ctx.runtimeIdentity?.agentId ?? ctx.agentId } : ctx,
  );
  if (!agent) {
    return null;
  }
  const { self } = agent;
  const refuse = (detail: string) => jsonResult({ ok: false, detail });

  return {
    name: GUIDES_TOOL_NAME,
    label: "Shohin guides",
    description: DESCRIPTION,
    parameters: PARAMETERS,
    execute: async (_toolCallId: string, input: Record<string, unknown>) => {
      const asked = request(input);
      if (typeof asked === "string") {
        return refuse(asked);
      }
      try {
        const result = await call(readToken(self, env), asked.tool, asked.args);
        if (!result.ok) {
          return refuse(result.error.slice(0, 500));
        }
        const unsaved = asked.tool === "draft_guide" ? notSaved(result.data) : null;
        if (unsaved) {
          return jsonResult(unsaved);
        }
        return jsonResult({
          ok: true,
          about: ABOUT,
          [asked.answer]: result.data,
        });
      } catch (error) {
        api.logger.warn(
          `todos-shohin: ${GUIDES_TOOL_NAME} failed: ${error instanceof Error ? error.message : "error"}`,
        );
        return refuse("Shohin can't be reached right now.");
      }
    },
  } as unknown as AnyAgentTool;
}
