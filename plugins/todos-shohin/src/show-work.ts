import {
  jsonResult,
  type TodoError,
  type AnyAgentTool,
  type OpenClawPluginApi,
  type OpenClawPluginToolContext,
  type TodoActor,
} from "wednesdayai/plugin-sdk";
import { readToken, type TodosShohinConfig } from "./config.ts";
import type { ShohinCall } from "./shohin-client.ts";
import { readWorkFile, uploadWorkFile, WorkFileError } from "./work-file.ts";

export const SHOW_WORK_TOOL_NAME = "todos_show_work";

const MAX_COMMENT = 2000;
const MAX_NAME = 200;

const DESCRIPTION =
  "Add something people can look at to a work task: a file, a web link or a comment. Do this before " +
  "you hand a task in (todos, status in_review) or complete it. Best is a picture or PDF of the " +
  "result, or a link to it. When there is nothing to show, add a comment that says what you did and " +
  "how to check it. Notes don't count, because people don't see them as the result. Everyone in the " +
  "organization can see what you add and you can't remove it, so leave out passwords and private " +
  "details. Not for tasks marked personal.";

const text = (description: string, maxLength: number) => ({
  type: "string",
  description,
  maxLength,
});
const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["id"],
  properties: {
    id: text("Todo id.", 200),
    file: text("Path of one PDF, JPEG, PNG or WebP file in your workspace, up to 10 MB.", 4096),
    fileName: text('What people see, such as "Home page, dark mode.png".', MAX_NAME),
    link: text("One http(s) address of the result. The task keeps the links it has.", 2000),
    linkLabel: text("A few words that name the link.", MAX_NAME),
    comment: text("What you did and how to check it, in plain words.", MAX_COMMENT),
  },
};

type Input = Partial<
  Record<"id" | "file" | "fileName" | "link" | "linkLabel" | "comment", unknown>
>;

/** The same actor as core's own todos tool, so both see the same tasks. */
function actorOf(ctx: OpenClawPluginToolContext): (TodoActor & { kind: "agent" }) | undefined {
  const agentId = ctx.runtimeIdentity?.agentId ?? ctx.agentId;
  if (!agentId) {
    return undefined;
  }
  const person = ctx.runtimeIdentity?.canonicalIdentity ?? ctx.canonicalIdentity;
  const direct = ctx.runtimeIdentity?.peerKind === "direct";
  return {
    kind: "agent",
    agentId,
    ...(person ? { person, ...(direct ? { private: true } : {}) } : {}),
  };
}

type ShohinComment = {
  body: string;
  author: { email: string } | null;
  authorAgentId: string | null;
  sendsBack?: boolean;
};

/** Whether the agent's own last comment already says this, so a run that repeats adds it once. */
function alreadySaid(
  comments: ShohinComment[],
  author: { email: string; agentId: string | null },
  body: string,
): boolean {
  const last = comments.findLastIndex(
    (entry) =>
      entry.author?.email.toLowerCase() === author.email &&
      (entry.authorAgentId?.toLowerCase() ?? null) === author.agentId,
  );
  return (
    comments[last]?.body === body &&
    // Work that came back since needs a new comment, or Shohin keeps asking for one.
    !comments.slice(last + 1).some((entry) => entry.sendsBack)
  );
}

const isWebAddress = (value: string): boolean =>
  URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);

export function createShowWorkTool(params: {
  api: OpenClawPluginApi;
  config: TodosShohinConfig;
  call: ShohinCall;
  ctx: OpenClawPluginToolContext;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): AnyAgentTool {
  const { api, config, call, ctx } = params;
  const warn = (message: string) => api.logger.warn(message);

  async function execute(_toolCallId: string, input: Input) {
    const refuse = (reason: string, detail?: string, added: string[] = []) =>
      jsonResult({
        ok: false,
        reason,
        ...(detail ? { detail } : {}),
        ...(added.length > 0 ? { added } : {}),
      });
    const said = (key: keyof Input): string =>
      typeof input[key] === "string" ? input[key].trim() : "";
    const actor = actorOf(ctx);
    const [id, file, link, comment] = [said("id"), said("file"), said("link"), said("comment")];
    if (!actor || !id) {
      return refuse("invalid-input");
    }
    if (!file && !link && !comment) {
      return refuse("invalid-input", "Give a file, a link or a comment.");
    }
    if (link && !isWebAddress(link)) {
      return refuse("invalid-input", "The link must be a full http or https address.");
    }
    if (comment.length > MAX_COMMENT) {
      return refuse("invalid-input", `Keep the comment under ${MAX_COMMENT} characters.`);
    }
    const added: string[] = [];
    try {
      // The scoped service decides whether this agent may see the task at all.
      const { todo } = await api.runtime.todos.get(actor, id);
      if ((todo as { personal?: true }).personal) {
        return refuse(
          "unsupported",
          "This is a personal task. Leave a note on it with the todos tool instead.",
        );
      }
      const own = config.agents[actor.agentId];
      const token = readToken(own ?? config.service, params.env);
      if (file) {
        const { data, name } = await readWorkFile({
          file,
          ctx,
          agentId: actor.agentId,
          stateDir: api.runtime.state.resolveStateDir(),
        });
        const offer = await call(token, "add_task_file", {
          taskId: id,
          name: (said("fileName") || name).slice(0, MAX_NAME),
        });
        if (!offer.ok) {
          warn(`todos-shohin: add_task_file refused (${offer.code})`);
          return refuse("unsupported", "Files can't be added to this task.");
        }
        await uploadWorkFile({
          offer: offer.data,
          data,
          warn,
          ...(params.fetchImpl ? { fetchImpl: params.fetchImpl } : {}),
        });
        added.push("file");
      }
      if (link) {
        // Shohin replaces the whole list, and an upload may have taken a while: read it again.
        const { links } = (await api.runtime.todos.get(actor, id)).todo;
        if (!links.some((entry) => entry.url === link)) {
          const label = said("linkLabel").slice(0, MAX_NAME);
          await api.runtime.todos.update(actor, id, {
            links: [
              ...links,
              { kind: "url", ref: link.slice(0, 512), url: link, ...(label ? { label } : {}) },
            ],
          });
        }
        added.push("link");
      }
      if (comment) {
        const thread = await call(token, "list_comments", { taskId: id });
        const author = {
          email: (own ?? config.service).email,
          agentId: own ? null : actor.agentId.toLowerCase(),
        };
        const repeated = thread.ok && alreadySaid(thread.data as ShohinComment[], author, comment);
        const result =
          !thread.ok || repeated
            ? thread
            : await call(token, "add_comment", {
                taskId: id,
                body: comment,
                ...(own ? {} : { authorAgentId: actor.agentId }),
              });
        if (!result.ok) {
          warn(`todos-shohin: a comment was refused (${result.code})`);
          return refuse("invalid-input", "The comment was not added.", added);
        }
        added.push("comment");
      }
      return jsonResult({ ok: true, added });
    } catch (error) {
      if (error instanceof WorkFileError) {
        return refuse("invalid-input", error.message, added);
      }
      // By name: the SDK copy a plugin loads can hold a second TodoError class.
      if (error instanceof Error && error.name === "TodoError") {
        return refuse((error as TodoError).code, undefined, added);
      }
      warn(
        `todos-shohin: ${SHOW_WORK_TOOL_NAME} failed: ${error instanceof Error ? error.message : "error"}`,
      );
      return refuse("unavailable", "The task list can't be reached right now.", added);
    }
  }

  return {
    name: SHOW_WORK_TOOL_NAME,
    label: "Show work",
    description: DESCRIPTION,
    parameters: PARAMETERS,
    // Two links added at once would each write the list without the other.
    executionMode: "sequential",
    execute,
  } as unknown as AnyAgentTool;
}
