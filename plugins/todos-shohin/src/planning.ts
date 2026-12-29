import { createHash } from "node:crypto";
import {
  jsonResult,
  type AnyAgentTool,
  type OpenClawPluginApi,
  type OpenClawPluginToolContext,
} from "wednesdayai/plugin-sdk";
import { readToken, type ShohinPrincipalConfig, type TodosShohinConfig } from "./config.ts";
import { mayActFor } from "./my-agents.ts";
import type { ShohinCall } from "./shohin-client.ts";

// Epics and decisions, for agents named in `planningAgents`. An agent acts as its own member in
// work projects. In a direct chat with someone who switched it on under "My agents" in Shohin,
// it also reaches that person's personal projects, with their token. Every id is traced to its project first:
// Shohin lets an agent read decisions on a personal task that was handed to it, and those must not
// reach a shared record.
// Shohin lets any AI member record an answer and type who decided, so there is no way to answer,
// close, move or delete anything from this tool.

export const PLANNING_TOOL_NAME = "shohin_planning";

const ACTIONS = [
  "projects",
  "project",
  "epic",
  "create_epic",
  "update_epic",
  "decisions",
  "decision",
  "ask",
  "edit_question",
  "add_action",
  "comments",
  "comment",
  "members",
] as const;
type Action = (typeof ACTIONS)[number];

const DESCRIPTION = `Epics and decisions in Shohin. Use the todos tool for ordinary tasks.
Read: projects; project (projectId: its epics); epic (epicId: text, action items with status); decisions (epicId: each question with its latest answer); decision (decisionId: options, all answers); comments (epicId or decisionId); members (who can own or be given work).
Write: create_epic (projectId, title, text); update_epic (epicId, title, text: text replaces all of it, so read it first); ask (epicId, title = the question, text = background with your recommendation first, options, owner, dueDate); edit_question (decisionId, only before it is answered); add_action (epicId, title, text, assignee, dueDate, links); comment (epicId or decisionId, text).
A person answers a decision in Shohin; you can't, so never write that someone decided unless an answer says so. Everyone in the organization can read work projects: leave out passwords and private matters. A project of kind personal is only for the person you are helping: don't repeat it elsewhere.`;

const text = (description: string, maxLength: number) => ({
  type: "string",
  description,
  maxLength,
});
const list = (description: string, items: object) => ({
  type: "array",
  description,
  maxItems: 20,
  items,
});
const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: [...ACTIONS] },
    projectId: text("Project id.", 200),
    epicId: text("Epic id.", 200),
    decisionId: text("Decision id.", 200),
    title: text("Epic or action item title, or the question to ask.", 500),
    text: text("Markdown text. Leaving it out or empty keeps what is there.", 20_000),
    options: list(
      "Answers to choose from. On edit_question they replace the whole list; an empty list changes nothing.",
      {
        type: "object",
        additionalProperties: false,
        required: ["label"],
        properties: {
          label: text("The answer.", 200),
          notes: text("What it means.", 2000),
        },
      },
    ),
    owner: text(
      "Who should answer: a person key, agent id or member id. Default on ask: the person you are helping.",
      200,
    ),
    assignee: text("Who does it: a person key, agent id or member id.", 200),
    dueDate: text("YYYY-MM-DD.", 10),
    links: list("Web links to add.", {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: { url: text("http(s) address.", 500), label: text("Its name.", 200) },
    }),
  },
};

type Member = { id: string; name?: string | null; email: string; kind?: string };
type Epic = {
  id: string;
  projectId: string;
  title: string;
  description: string | null;
  updatedAt: string;
};
type EpicDetail = Epic & {
  project: { id: string; name: string; kind: string };
  commentCount: number;
  tasks: Array<{
    id: string;
    title: string;
    status: string;
    priority: string;
    dueDate: string | null;
    completedAt: string | null;
    assignee: Member | null;
    assigneeAgentId: string | null;
    readiness: string;
    links: unknown[];
  }>;
};
type Project = { id: string; name: string; kind: string; companyName?: string | null };
type Answer = {
  optionLabel: string | null;
  answer: string | null;
  decidedBy: string;
  decidedAt: string;
  recordedBy: Member | null;
};
type Decision = {
  id: string;
  question: string;
  status: string;
  waitingOn: string | null;
  dueDate: string | null;
  projectId: string;
  parent: { kind: string; id: string; title: string };
  owner: Member | null;
  latestAnswer: Answer | null;
};
type DecisionDetail = Decision & {
  context: string | null;
  options: Array<{ id: string; label: string; notes: string | null }>;
  answers: Answer[];
  commentCount: number;
};
type Comment = {
  body: string;
  author: Member | null;
  authorAgentId?: string | null;
  createdAt: string;
};
type Assignee = { id: string | null; label: string; email: string | null };

class Refused extends Error {}
/** Not in a project this turn's member may use here; nothing was written yet. */
class NotHere extends Refused {}

const nameOf = (member: Member | null) => member?.name || member?.email || null;
// `decidedBy` is free text, so who really recorded it goes beside it.
const showAnswer = (entry: Answer) => ({
  option: entry.optionLabel,
  answer: entry.answer,
  decidedBy: entry.decidedBy,
  recordedBy: nameOf(entry.recordedBy),
  decidedAt: entry.decidedAt,
});
const showDecision = (entry: Decision) => ({
  id: entry.id,
  question: entry.question,
  status: entry.status,
  waitingOn: entry.waitingOn,
  dueDate: entry.dueDate,
  on: entry.parent,
  owner: nameOf(entry.owner),
  latestAnswer: entry.latestAnswer && showAnswer(entry.latestAnswer),
});

export function createPlanningTool(params: {
  api: Pick<OpenClawPluginApi, "logger">;
  config: TodosShohinConfig;
  call: ShohinCall;
  ctx: OpenClawPluginToolContext;
  env?: NodeJS.ProcessEnv;
}): AnyAgentTool | null {
  const { api, config, ctx } = params;
  const agentId = ctx.runtimeIdentity?.agentId ?? ctx.agentId;
  const self = agentId ? config.agents[agentId] : undefined;
  if (!agentId || !self || !config.planningAgents?.includes(agentId)) {
    return null;
  }
  // What it reads is for the organization, so not in a group, and not for someone who isn't in
  // `people`. A run that nobody sent, such as a scheduled meeting, has no sender at all.
  const person = ctx.runtimeIdentity?.canonicalIdentity ?? ctx.canonicalIdentity;
  const helped = person && Object.hasOwn(config.people, person) ? person : undefined;
  const peerKind = ctx.runtimeIdentity?.peerKind;
  if ((peerKind && peerKind !== "direct") || (!helped && (person || ctx.requesterSenderId))) {
    return null;
  }
  const chattingWith = peerKind === "direct" && helped ? config.people[helped] : undefined;
  // Set once this call needs their personal projects and they let the agent in.
  let owner: ShohinPrincipalConfig | undefined;
  // Whose token is in use: the agent's, or the owner's for their personal projects.
  let acting: ShohinPrincipalConfig = self;

  async function run<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    const result = await params.call(readToken(acting, params.env), tool, args);
    if (!result.ok) {
      // A repeated key answers with what it made the first time.
      const made = result.details?.resourceId;
      if (result.code === "IDEMPOTENCY_CONFLICT" && typeof made === "string") {
        return { id: made } as T;
      }
      const Failure = result.code === "NOT_FOUND" ? NotHere : Refused;
      throw new Failure(result.error.slice(0, 500));
    }
    return result.data as T;
  }
  async function enterPersonal(): Promise<boolean> {
    const allowed =
      chattingWith &&
      (await mayActFor({
        ...params,
        owner: chattingWith,
        agentId: agentId!,
        warn: (message) => api.logger.warn(message),
      }));
    if (allowed) {
      owner = acting = chattingWith;
    }
    return owner !== undefined;
  }
  function checkKind(kind: string) {
    if ((kind === "personal") !== (acting === owner)) {
      throw new NotHere(
        kind === "personal"
          ? "This is a personal project. Only work projects can be used here."
          : "You can't open this work project.",
      );
    }
  }

  async function openProject(projectId: string) {
    const project = await run<Project & { epics: Epic[] }>("get_project", { projectId });
    checkKind(project.kind);
    return project;
  }
  async function openEpic(epicId: string) {
    const epic = await run<EpicDetail>("get_epic", { epicId });
    checkKind(epic.project.kind);
    return epic;
  }
  async function openDecision(decisionId: string) {
    const decision = await run<DecisionDetail>("get_decision", { decisionId });
    await openProject(decision.projectId);
    return decision;
  }

  const members = () => run<Assignee[]>("list_assignees", {});
  async function memberId(name: string): Promise<string> {
    const configured = Object.hasOwn(config.people, name)
      ? config.people[name]
      : config.agents[name];
    const found = (await members()).find((entry) =>
      configured ? entry.email?.toLowerCase() === configured.email : entry.id === name,
    );
    if (!found?.id) {
      throw new Refused(`"${name}" isn't a member who can be given work. Use the members action.`);
    }
    return found.id;
  }

  /** One key per place and title, so a run that repeats doesn't make a second one. */
  const keyOf = (...parts: string[]) =>
    `todos-shohin:planning:${createHash("sha256").update(JSON.stringify(parts)).digest("hex")}`;

  async function perform(input: Record<string, unknown>): Promise<object> {
    const said = (key: string): string => {
      const value = input[key];
      return typeof value === "string" ? value.trim() : "";
    };
    const need = (key: string): string => {
      const value = said(key);
      if (!value) {
        throw new Refused(`${said("action")} needs ${key}.`);
      }
      return value;
    };
    const dueDate = said("dueDate");
    if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
      throw new Refused("dueDate must be YYYY-MM-DD.");
    }
    const options = (
      Array.isArray(input.options)
        ? (input.options as Array<{ label: string; notes?: string }>)
        : []
    ).map(({ label, notes }) => ({ label: label.trim(), ...(notes?.trim() ? { notes } : {}) }));

    switch (said("action") as Action) {
      case "projects": {
        const projects = await run<Project[]>("list_projects", { scope: "organization" });
        if (await enterPersonal()) {
          projects.push(...(await run<Project[]>("list_projects", { scope: "personal" })));
        }
        return {
          projects: projects
            .filter((project) => owner || project.kind !== "personal")
            .map(({ id, name, kind, companyName }) => ({ id, name, kind, companyName })),
        };
      }
      case "project": {
        const { id, name, epics } = await openProject(need("projectId"));
        return {
          project: { id, name },
          epics: epics.map((epic) => ({
            id: epic.id,
            title: epic.title,
            updatedAt: epic.updatedAt,
          })),
        };
      }
      case "epic": {
        const epic = await openEpic(need("epicId"));
        return {
          epic: {
            id: epic.id,
            title: epic.title,
            text: epic.description,
            project: { id: epic.project.id, name: epic.project.name },
            commentCount: epic.commentCount,
          },
          actions: epic.tasks.map((task) => ({
            id: task.id,
            title: task.title,
            status: task.status,
            blocked: task.readiness === "blocked",
            assignee: nameOf(task.assignee) ?? task.assigneeAgentId,
            dueDate: task.dueDate,
            completedAt: task.completedAt,
            links: task.links,
          })),
        };
      }
      case "create_epic": {
        const { id: projectId } = await openProject(need("projectId"));
        const title = need("title");
        const { id } = await run<Epic>("create_epic", {
          projectId,
          title,
          ...(said("text") ? { description: input.text } : {}),
          idempotencyKey: keyOf("epic", projectId, title),
        });
        return { id };
      }
      case "update_epic": {
        const { id: epicId } = await openEpic(need("epicId"));
        if (!said("title") && !said("text")) {
          throw new Refused("Give a title or text.");
        }
        await run("update_epic", {
          epicId,
          ...(said("title") ? { title: said("title") } : {}),
          ...(said("text") ? { description: input.text } : {}),
        });
        return { id: epicId };
      }
      case "decisions": {
        const { id: epicId } = await openEpic(need("epicId"));
        const decisions = await run<Decision[]>("list_decisions", { epicId });
        return { decisions: decisions.map(showDecision) };
      }
      case "decision": {
        const decision = await openDecision(need("decisionId"));
        return {
          decision: {
            ...showDecision(decision),
            text: decision.context,
            options: decision.options.map(({ label, notes }) => ({ label, notes })),
            answers: decision.answers.map(showAnswer),
            commentCount: decision.commentCount,
          },
        };
      }
      case "ask": {
        const { id: epicId } = await openEpic(need("epicId"));
        const question = need("title");
        const asked = await run<Decision[]>("list_decisions", { epicId });
        const same = asked.find((entry) => entry.question === question);
        if (same) {
          return { id: same.id, alreadyThere: true };
        }
        const owner = said("owner") || helped;
        const { id } = await run<Decision>("create_decision", {
          epicId,
          question,
          ...(said("text") ? { context: input.text } : {}),
          ...(options.length > 0 ? { options } : {}),
          ...(owner ? { ownerId: await memberId(owner) } : {}),
          ...(dueDate ? { dueDate } : {}),
        });
        return { id };
      }
      case "edit_question": {
        const decision = await openDecision(need("decisionId"));
        // An answer must keep meaning what it meant when it was given.
        if (
          decision.answers.length > 0 ||
          !["open", "waiting_on_other"].includes(decision.status)
        ) {
          throw new Refused("This is already answered or closed. Ask a new question instead.");
        }
        const known = new Map(decision.options.map((option) => [option.label, option.id]));
        const patch = {
          ...(said("title") ? { question: said("title") } : {}),
          ...(said("text") ? { context: input.text } : {}),
          ...(options.length > 0
            ? {
                options: options.map((option) => {
                  const id = known.get(option.label);
                  known.delete(option.label);
                  return id ? { id, ...option } : option;
                }),
              }
            : {}),
          ...(said("owner") ? { ownerId: await memberId(said("owner")) } : {}),
          ...(dueDate ? { dueDate } : {}),
        };
        if (Object.keys(patch).length === 0) {
          throw new Refused("Nothing to change.");
        }
        await run("update_decision", { decisionId: decision.id, ...patch });
        return { id: decision.id };
      }
      case "add_action": {
        const epic = await openEpic(need("epicId"));
        const title = need("title");
        const links = Array.isArray(input.links)
          ? (input.links as Array<{ url: string; label?: string }>)
          : [];
        const { id } = await run<{ id: string }>("create_task", {
          projectId: epic.project.id,
          epicId: epic.id,
          title,
          ...(said("text") ? { description: input.text } : {}),
          ...(said("assignee") ? { assigneeId: await memberId(said("assignee")) } : {}),
          // Tasks belong to the person they were asked for by, so it shows in their list.
          ...(helped ? { requestedById: await memberId(helped) } : {}),
          ...(dueDate ? { dueDate } : {}),
          ...(links.length > 0
            ? {
                links: links.map(({ url, label }) => ({
                  kind: "url",
                  ref: url,
                  url,
                  ...(label?.trim() ? { label } : {}),
                })),
              }
            : {}),
          idempotencyKey: keyOf("action", epic.id, title),
        });
        return { id };
      }
      case "comments":
      case "comment": {
        const [epicId, decisionId] = [said("epicId"), said("decisionId")];
        if (!epicId === !decisionId) {
          throw new Refused("Give an epicId or a decisionId, not both.");
        }
        const parent = epicId
          ? { epicId: (await openEpic(epicId)).id }
          : { decisionId: (await openDecision(decisionId)).id };
        const comments = await run<Comment[]>("list_comments", parent);
        if (said("action") === "comments") {
          return {
            comments: comments.map((entry) => ({
              by: entry.authorAgentId ?? nameOf(entry.author),
              at: entry.createdAt,
              text: entry.body,
            })),
          };
        }
        const body = need("text");
        const last = comments.at(-1);
        if (last?.body === body && last.author?.email.toLowerCase() === acting.email) {
          return { alreadyThere: true };
        }
        await run("add_comment", {
          ...parent,
          body,
          // With the owner's token, or it would read as their own words.
          ...(acting === owner ? { authorAgentId: agentId } : {}),
        });
        return {};
      }
      case "members": {
        const keys = new Map(
          [
            ...Object.entries(config.people),
            // memberId() reads a shared key as the person, so such an agent goes by member id.
            ...Object.entries(config.agents).filter(([key]) => !Object.hasOwn(config.people, key)),
          ].map(([key, { email }]) => [email, key]),
        );
        return {
          members: (await members())
            .filter((entry) => entry.id)
            .map(({ id, label, email }) => ({
              use: keys.get(email?.toLowerCase() ?? "") ?? id,
              name: label,
            })),
        };
      }
      default:
        throw new Refused(`Unknown action. Use one of: ${ACTIONS.join(", ")}.`);
    }
  }

  /** As the agent; when the place isn't in a work project it sees, in the owner's personal ones. */
  async function performAnywhere(input: Record<string, unknown>): Promise<object> {
    acting = self!;
    owner = undefined;
    try {
      return await perform(input);
    } catch (error) {
      if (!(error instanceof NotHere) || !(await enterPersonal())) {
        throw error;
      }
      return perform(input);
    }
  }

  return {
    name: PLANNING_TOOL_NAME,
    label: "Shohin planning",
    description: DESCRIPTION,
    parameters: PARAMETERS,
    // Looking for a repeat and then adding is two calls, and `acting` belongs to one at a time.
    executionMode: "sequential",
    execute: async (_toolCallId: string, input: Record<string, unknown>) => {
      try {
        return jsonResult({ ok: true, ...(await performAnywhere(input)) });
      } catch (error) {
        if (error instanceof Refused) {
          return jsonResult({ ok: false, detail: error.message });
        }
        api.logger.warn(
          `todos-shohin: ${PLANNING_TOOL_NAME} failed: ${error instanceof Error ? error.message : "error"}`,
        );
        return jsonResult({ ok: false, detail: "Shohin can't be reached right now." });
      }
    },
  } as unknown as AnyAgentTool;
}
