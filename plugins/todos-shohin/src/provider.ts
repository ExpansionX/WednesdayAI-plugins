import {
  TodoError,
  type Todo,
  type TodoAuthor,
  type TodoCreateRecord,
  type TodoLink,
  type TodoListQuery,
  type TodoNote,
  type TodoPatch,
  type TodoProject,
  type TodoProjectVisibility,
  type TodoProvider,
  type TodoProviderCapabilities,
  type TodoStatus,
} from "wednesdayai/plugin-sdk";
import { readToken, type ShohinPrincipalConfig, type TodosShohinConfig } from "./config.ts";
import { mayActFor } from "./my-agents.ts";
import type { ShohinCall, ShohinFail, ShohinResult } from "./shohin-client.ts";
import {
  fromShohinStatus,
  isShohinTerminal,
  SHOHIN_TODO_STATUSES,
  toShohinStatus,
  transitionPath,
  UnknownShohinStatusError,
  type ShohinStatus,
} from "./status.ts";

// ADR 2712 provider over Shohin's MCP tools. Every write uses the token of whoever acts: the
// person, the agent's own AI member, or the service member (an agent with no token, the
// operator). A task's ownerPerson is the configured person it was requested by (Shohin
// ADR-0021), whoever created it. Reads go through the service member, which sees every
// organization project. Personal projects are reached only through forPersonal(), which reads and
// writes them with that person's own token, because Shohin shows them to nobody else. The default
// project is the "no project" bucket: its tasks report no projectId and it is never listed.
// It is a work project that everyone's agents can read, so what an agent saves for a person without
// a project goes to that person's own Inbox in Shohin instead, for them to sort.

const DEFAULT_PROJECT_NAME = "WednesdayAI tasks";
// Core's TODO_SUGGESTED_TAG: a promise noticed in chat that the person hasn't kept yet.
const SUGGESTED_TAG = "suggested";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

// Core has these since SDK contract 2.93; the plugin also runs on older ones, which never call
// forPersonal and so never see a personal row.
type PersonalTodo = Todo & { personal?: true };
type PersonalProject = TodoProject & { personal?: true };
// Since SDK contract 2.109: whose project it is, and where a personal task goes by default.
// `description` since 2.122.
type LabelledProject = PersonalProject & {
  companyName?: string | null;
  isDefault?: true;
  description?: string;
};
// Core's todos tool answers the todo it gets, so an agent reads this without a change to the contract.
type RemindedTodo = Todo & { reminder?: string };
// Read by agents with the shohin_guides tool.
type GuidedTodo = PersonalTodo & { guide?: { id: string; title: string } };
// Since SDK contract 2.124: the text an edit was made on, and the one tick box it changes.
type TextPatch = TodoPatch & {
  previousDescription?: string;
  tickItem?: { number: number; text: string; done: boolean };
};
type PersonalQuery = TodoListQuery & { personal?: boolean };

type ShohinPerson = { id: string; email: string } | null;
type ShohinTask = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: Todo["priority"];
  dueDate: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
  projectId: string;
  assignee: ShohinPerson;
  createdBy: ShohinPerson;
  requestedBy?: ShohinPerson;
  assigneeAgentId: string | null;
  tags: string[];
  links: TodoLink[];
  notes?: ShohinNote[];
  /** Someone else's personal task, assigned to the reading member. */
  delegated?: boolean;
  /** The published guide the task follows. Only `get_task` sends it, and not an older Shohin. */
  guide?: { id: string; title: string } | null;
  /** Whose Inbox the task waits in, without a project yet (Shohin ADR-0030). */
  inbox?: "internal" | "personal" | null;
};
type ShohinNote = {
  id: string;
  body: string;
  createdAt: string;
  author: ShohinPerson;
  authorAgentId: string | null;
  taskId: string;
};
type ShohinProject = {
  id: string;
  name: string;
  kind: string;
  status: string;
  requestedById: string | null;
  description?: string | null;
  /** Shohin ADR-0029; an older Shohin sends neither. */
  companyName?: string | null;
  isDefaultPersonal?: boolean;
};
type MatchGroup = {
  requestedById?: string | null;
  assigneeId?: string;
  assigneeAgentId?: string;
};
type AssigneeOption = { id: string | null; email: string | null };

const INVALID_INPUT_CODES = new Set([
  "INVALID_ARGUMENTS",
  "INVALID_ASSIGNMENT",
  "INVALID_TRANSITION",
  "INVALID_FILTER",
  "INVALID_CURSOR",
  "INVALID_PARENT",
  "INVALID_PROJECT_KIND",
  "INVALID_RELATION",
  "INVALID_REQUESTER",
  "UNRESOLVED_PREREQUISITES",
  "INCOMPLETE_SUBTASKS",
  "CROSS_SCOPE_DEPENDENCY",
]);

// Shohin's reasons for refusing a move are written for the person who asked, so they pass as they
// are, without the tool's name.
const MOVE_REFUSED_CODES = new Set([
  "FORBIDDEN",
  "BILLING_NOT_ALLOWED",
  "PERSONAL_PROJECT_OWNER",
  "ASSIGNEE_NOT_ALLOWED",
  "INVALID_HIERARCHY",
  "DEPENDENCY_PROJECT_MISMATCH",
]);

// Ours rather than Shohin's words, which name tools that an agent here doesn't have. It doesn't name
// todos_show_work: a fixed tool list may leave that out, and the provider can't see the list.
const NOTHING_TO_SEE =
  "People will see nothing to look at on this task. Add a file or a comment to it if you have a tool for that, or a web link (todos update with links, and the ones it already has). If you can't, say in your reply what you did and how to check it.";

const IN_THEIR_INBOX =
  "Saved to the person's own Inbox in Shohin, without a project. Only they can open it there, so don't look for it or save it again. If you are talking with them, tell them it is there to sort.";

function failure(tool: string, result: ShohinFail): Error {
  if (result.code === "NOT_FOUND") {
    return new TodoError("not-found", `${tool}: ${result.error}`);
  }
  if (tool === "move_task" && MOVE_REFUSED_CODES.has(result.code)) {
    return new TodoError("invalid-input", result.error);
  }
  // Someone changed the text since it was read. Shohin's reason is for the person, so it passes as is.
  if ((tool === "tick_task_item" || tool === "update_task") && result.code === "CONFLICT") {
    return new TodoError("invalid-input", result.error);
  }
  if (result.code === "ASSIGNEE_NOT_ALLOWED") {
    return new TodoError("unknown-assignee", `${tool}: ${result.error}`);
  }
  if (INVALID_INPUT_CODES.has(result.code)) {
    return new TodoError("invalid-input", `${tool}: ${result.error}`);
  }
  return new Error(`todos-shohin: ${tool} failed (${result.code}): ${result.error}`);
}

function isNotFound(error: unknown): boolean {
  return error instanceof TodoError && error.code === "not-found";
}

type ShohinView = TodoProvider & {
  forAuthor(author: TodoAuthor): Pick<TodoProvider, "update" | "createProject">;
};
export type ShohinTodoProvider = ShohinView & {
  forPersonal(viewer: { person: string; agentId?: string }): ShohinView | undefined;
};

export function createShohinTodoProvider(params: {
  config: TodosShohinConfig;
  call: ShohinCall;
  env?: NodeJS.ProcessEnv;
  warn?: (message: string) => void;
}): ShohinTodoProvider {
  const { config, call } = params;
  const env = params.env ?? process.env;
  const personByEmail = new Map(
    Object.entries(config.people).map(([person, entry]) => [entry.email, person]),
  );
  const agentByEmail = new Map(
    Object.entries(config.agents).map(([agent, entry]) => [entry.email, agent]),
  );
  const reportedStatuses = new Set<string>();
  let memberIdByEmail: Map<string, string> | undefined;
  let defaultProjectId: Promise<string | undefined> | undefined;

  const serviceToken = () => readToken(config.service, env);
  const principalOf = (person: string): ShohinPrincipalConfig => {
    const entry = config.people[person];
    if (!entry) {
      throw new TodoError("invalid-input", `todos-shohin: person "${person}" has no Shohin token`);
    }
    return entry;
  };
  const agentPrincipal = (author: TodoAuthor): ShohinPrincipalConfig | undefined =>
    author.kind === "agent" && author.id ? config.agents[author.id] : undefined;
  const tokenOf = (author: TodoAuthor): string =>
    readToken(
      author.kind === "person"
        ? principalOf(author.id ?? "")
        : (agentPrincipal(author) ?? config.service),
      env,
    );

  async function run(token: string, tool: string, args: Record<string, unknown>) {
    const result = await call(token, tool, args);
    if (!result.ok) {
      throw failure(tool, result);
    }
    return result;
  }
  const runService = (tool: string, args: Record<string, unknown>) =>
    run(serviceToken(), tool, args);

  // The default project is created idempotently by the service member, so every gateway (and
  // every restart) lands on the same one without a lookup by name. Once someone deletes it in
  // Shohin the key answers "not found" for good, which means this organization has none.
  function defaultProject(): Promise<string | undefined> {
    if (config.defaultProjectId) {
      return Promise.resolve(config.defaultProjectId);
    }
    defaultProjectId ??= runService("create_project", {
      name: DEFAULT_PROJECT_NAME,
      kind: "internal",
      idempotencyKey: "todos-shohin:default-project",
    })
      .then((result) => (result.data as ShohinProject).id)
      .catch((error: unknown) => {
        if (isNotFound(error)) {
          return undefined;
        }
        defaultProjectId = undefined;
        throw error;
      });
    return defaultProjectId;
  }

  async function requireDefaultProject(): Promise<string> {
    const id = await defaultProject();
    if (!id) {
      throw new TodoError(
        "invalid-input",
        "todos-shohin: Shohin has no default project any more, so choose a project",
      );
    }
    return id;
  }

  async function membersByEmail(refresh = false): Promise<Map<string, string>> {
    if (memberIdByEmail && !refresh) {
      return memberIdByEmail;
    }
    // list_assignees answers [] while the service member sees no project at all.
    await defaultProject();
    const options = (await runService("list_assignees", {})).data as AssigneeOption[];
    const map = new Map<string, string>();
    for (const option of options) {
      if (option.id && option.email) {
        map.set(option.email.toLowerCase(), option.id);
      }
    }
    memberIdByEmail = map;
    return map;
  }

  async function memberIdOf(
    principal: ShohinPrincipalConfig | undefined,
  ): Promise<string | undefined> {
    if (!principal) {
      return undefined;
    }
    const members = await membersByEmail();
    return members.get(principal.email) ?? (await membersByEmail(true)).get(principal.email);
  }

  async function requireMemberId(
    name: string,
    principal: ShohinPrincipalConfig | undefined,
  ): Promise<string> {
    const id = await memberIdOf(principal);
    if (!id) {
      throw new TodoError(
        "unknown-assignee",
        `todos-shohin: "${name}" is not a configured member of the Shohin organization`,
      );
    }
    return id;
  }

  const personOf = (who: ShohinPerson): string | undefined =>
    who ? personByEmail.get(who.email.toLowerCase()) : undefined;
  const agentOf = (who: ShohinPerson): string | undefined =>
    who ? agentByEmail.get(who.email.toLowerCase()) : undefined;

  function authorOf(who: ShohinPerson): TodoAuthor | undefined {
    const person = personOf(who);
    const agent = agentOf(who);
    return person
      ? { kind: "person", id: person }
      : agent
        ? { kind: "agent", id: agent }
        : undefined;
  }

  // A person's own creates are always theirs in Shohin; anyone else names who asked.
  async function requesterArgs(
    author: TodoAuthor,
    ownerPerson: string | null,
  ): Promise<Record<string, string>> {
    return ownerPerson && author.kind !== "person"
      ? { requestedById: await requireMemberId(ownerPerson, principalOf(ownerPerson)) }
      : {};
  }

  function shohinStatusOf(status: TodoStatus): ShohinStatus {
    const mapped = toShohinStatus(status);
    if (!mapped) {
      throw new TodoError("unsupported", `todos-shohin: Shohin has no "${status}" status`);
    }
    return mapped;
  }

  /** Sets `work.asked` when Shohin asks for something to look at, also if a later step is refused. */
  async function walkStatus(
    token: string,
    taskId: string,
    from: ShohinStatus,
    to: ShohinStatus,
    work: { asked: boolean },
  ): Promise<void> {
    let current = from;
    if (current === to) {
      return;
    }
    if (isShohinTerminal(current)) {
      const reopened = (await run(token, "reopen_task", { taskId })).data as ShohinTask;
      current = reopened.status as ShohinStatus;
      // Shohin reopens unplanned work into Planning, and a note without a project into the Inbox.
      // That is as open as it gets here, so asking for `todo` ends there instead of failing.
      if (to === "todo" && fromShohinStatus(current) === "backlog") {
        return;
      }
    }
    for (const step of transitionPath(current, to)) {
      const { data } = await run(token, "transition_task", { taskId, status: step });
      work.asked = Boolean((data as { reminder?: unknown }).reminder);
    }
  }

  /** Only an agent can act on it, so the Tasks panel never shows it. */
  const reminded = (todo: Todo, asked: boolean, author: TodoAuthor): RemindedTodo =>
    asked && author.kind === "agent" ? { ...todo, reminder: NOTHING_TO_SEE } : todo;

  async function assignmentArgs(
    patch: { assigneePerson?: string | null; assigneeAgent?: string | null },
    current?: ShohinTask,
  ): Promise<Record<string, unknown>> {
    if (patch.assigneePerson) {
      return {
        assigneeId: await requireMemberId(
          patch.assigneePerson,
          config.people[patch.assigneePerson],
        ),
      };
    }
    if (patch.assigneeAgent) {
      const own = config.agents[patch.assigneeAgent];
      return own
        ? { assigneeId: await requireMemberId(patch.assigneeAgent, own) }
        : { assigneeAgentId: patch.assigneeAgent };
    }
    // Shohin holds one assignment slot: clearing it for the kind that is not set would
    // unassign the other kind.
    const heldByAgent = Boolean(current?.assigneeAgentId || agentOf(current?.assignee ?? null));
    const clearsPerson =
      patch.assigneePerson === null && Boolean(current?.assignee) && !heldByAgent;
    const clearsAgent = patch.assigneeAgent === null && heldByAgent;
    return clearsPerson || clearsAgent ? { assigneeId: null } : {};
  }

  // An agent with its own member may still hold tasks assigned by name before it had one.
  async function agentAssignments(agentId: string): Promise<MatchGroup[]> {
    const memberId = await memberIdOf(config.agents[agentId]);
    return [{ assigneeAgentId: agentId }, ...(memberId ? [{ assigneeId: memberId }] : [])];
  }

  // Shohin's match groups, at most four of its limit of five. `undefined` means no restriction.
  async function matchGroups(query: TodoListQuery): Promise<MatchGroup[] | undefined> {
    const groups = await visibilityGroups(query.visibility);
    if (!query.assigneeAgent) {
      return groups;
    }
    const assignments = await agentAssignments(query.assigneeAgent);
    // A task has one assignee, so a group that already names a different one matches nothing.
    return groups === undefined
      ? assignments
      : groups.flatMap((group) => {
          const held = assignments.find(
            (assignment) =>
              assignment.assigneeId === group.assigneeId &&
              assignment.assigneeAgentId === group.assigneeAgentId,
          );
          if (held) {
            return [group];
          }
          return group.assigneeId || group.assigneeAgentId
            ? []
            : assignments.map((assignment) => ({ ...group, ...assignment }));
        });
  }

  async function visibilityGroups(
    visibility: TodoListQuery["visibility"],
  ): Promise<MatchGroup[] | undefined> {
    if ("all" in visibility) {
      return undefined;
    }
    const groups: MatchGroup[] = [];
    if (visibility.ownerPerson) {
      const id = await memberIdOf(config.people[visibility.ownerPerson]);
      if (id) {
        groups.push({ requestedById: id });
      }
    }
    if (visibility.assigneePerson) {
      const id = await memberIdOf(config.people[visibility.assigneePerson]);
      if (id) {
        groups.push({ assigneeId: id });
      }
    }
    if (visibility.unownedAssigneeAgent) {
      for (const assignment of await agentAssignments(visibility.unownedAssigneeAgent)) {
        groups.push({ requestedById: null, ...assignment });
      }
    }
    return groups;
  }

  const capabilities: TodoProviderCapabilities = {
    statuses: SHOHIN_TODO_STATUSES,
    notes: true,
    tags: true,
    projects: true,
  };

  function toNote(note: ShohinNote): TodoNote {
    const author: TodoAuthor = note.authorAgentId
      ? { kind: "agent", id: note.authorAgentId }
      : (authorOf(note.author) ?? { kind: "operator" });
    return { id: note.id, todoId: note.taskId, author, text: note.body, createdAt: note.createdAt };
  }

  async function memberPersonById(): Promise<Map<string, string>> {
    const members = await membersByEmail();
    const byId = new Map<string, string>();
    for (const [email, id] of members) {
      const person = personByEmail.get(email);
      if (person) {
        byId.set(id, person);
      }
    }
    return byId;
  }

  function toProject(project: ShohinProject, personById: Map<string, string>): LabelledProject {
    return {
      id: project.id,
      name: project.name,
      ownerPerson: (project.requestedById && personById.get(project.requestedById)) || null,
      archived: project.status === "archived",
      ...(project.companyName !== undefined ? { companyName: project.companyName } : {}),
      ...(project.description ? { description: project.description } : {}),
    };
  }

  /**
   * Saves an agent's task in the person's own Inbox, with the person's token: Shohin lets nobody
   * else in. The answer repeats what the agent sent, never the stored item, which the person may
   * have changed since.
   */
  async function createInInbox(
    input: TodoCreateRecord,
    ownerPerson: string,
  ): Promise<{ todo: RemindedTodo; created: boolean }> {
    const token = readToken(principalOf(ownerPerson), env);
    // Shohin records the person as its author, so the text says who really saved it.
    const assignee = input.assigneeAgent ?? input.assigneePerson;
    const from = [
      `Saved by ${input.createdBy.id ?? "an agent"}.`,
      ...(assignee && assignee !== ownerPerson ? [`To be done by ${assignee}.`] : []),
    ].join(" ");
    const result = await call(token, "add_to_inbox", {
      title: input.title,
      description: input.description ? `${input.description}\n\n${from}` : from,
      ...(input.dueAt ? { dueDate: input.dueAt } : {}),
      personal: true,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    });
    const existing = result.ok ? undefined : result.details?.resourceId;
    if (!result.ok && !(result.code === "IDEMPOTENCY_CONFLICT" && typeof existing === "string")) {
      throw failure("add_to_inbox", result);
    }
    const id = result.ok ? (result.data as ShohinTask).id : String(existing);
    const created = result.ok && !result.replayed;
    if (
      created &&
      (input.tags.length > 0 || input.links.length > 0 || input.priority !== "medium")
    ) {
      // The Inbox takes only text and a date. The item exists by now, so a failure here must not
      // make the caller save it again.
      const { tags, links, priority } = input;
      await run(token, "update_task", { taskId: id, tags, links, priority }).catch(
        (error: unknown) =>
          params.warn?.(`todos-shohin: saved ${id} without its tags and links: ${String(error)}`),
      );
    }
    const now = new Date().toISOString();
    const { idempotencyKey: _key, assigneeAgent: _agent, assigneePerson: _person, ...sent } = input;
    const todo: PersonalTodo = {
      ...sent,
      id,
      status: "backlog",
      createdAt: now,
      updatedAt: now,
      personal: true,
    };
    return { todo: { ...todo, reminder: IN_THEIR_INBOX }, created };
  }

  async function listOwnProjects(): Promise<TodoProject[]> {
    const defaultId = await defaultProject();
    const projects = (await runService("list_projects", { scope: "organization" }))
      .data as ShohinProject[];
    const personById = await memberPersonById();
    return projects
      .filter((project) => project.id !== defaultId && project.kind !== "personal")
      .map((project) => toProject(project, personById));
  }
  const scopeOf = (personal: boolean | undefined): "all" | "personal" | "organization" =>
    personal === undefined ? "all" : personal ? "personal" : "organization";

  /** The provider as the service member sees it or, with `person`, as that person does. */
  function view(person?: string, agentId?: string): ShohinView {
    // Someone else's private task, assigned to this reader, is for the reader alone: its owner
    // let in neither the reader's agents nor the people the service member answers.
    // So is their own Inbox: "My agents" opens personal projects, not notes not yet sorted.
    const hidden = (task: ShohinTask): boolean =>
      (task.delegated === true || task.inbox === "personal") &&
      (person === undefined || agentId !== undefined);
    const personToken = () => readToken(principalOf(person ?? ""), env);
    const read = (tool: string, args: Record<string, unknown>) =>
      person === undefined ? runService(tool, args) : run(personToken(), tool, args);

    /** The person's own personal projects; none in the service member's view. */
    async function personalProjects(): Promise<ShohinProject[]> {
      return person === undefined
        ? []
        : ((await read("list_projects", { scope: "personal" })).data as ShohinProject[]);
    }
    const personalIds = async (): Promise<ReadonlySet<string>> =>
      new Set((await personalProjects()).map((project) => project.id));
    const isPersonal = (task: ShohinTask, personal: ReadonlySet<string>): boolean =>
      task.delegated === true || task.inbox === "personal" || personal.has(task.projectId);

    async function toTodo(task: ShohinTask, personal: ReadonlySet<string>): Promise<GuidedTodo> {
      if (task.requestedBy === undefined) {
        throw new Error(
          "todos-shohin: Shohin does not report who a task was requested by; update Shohin",
        );
      }
      const owner = personOf(task.requestedBy);
      const assigneeAgent = agentOf(task.assignee) ?? task.assigneeAgentId;
      const assigneePerson = personOf(task.assignee);
      const defaultId = await defaultProject();
      return {
        id: task.id,
        title: task.title,
        ...(task.description ? { description: task.description } : {}),
        status: fromShohinStatus(task.status),
        priority: task.priority,
        ownerPerson: owner ?? null,
        ...(assigneePerson ? { assigneePerson } : {}),
        ...(assigneeAgent ? { assigneeAgent } : {}),
        // A delegated task's project is not the reader's to see, and an Inbox has none to show.
        ...(task.projectId !== defaultId && !task.delegated && !task.inbox
          ? { projectId: task.projectId }
          : {}),
        tags: task.tags,
        ...(task.dueDate ? { dueAt: task.dueDate } : {}),
        links: task.links ?? [],
        createdBy: authorOf(task.createdBy) ?? { kind: "system" },
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        ...(task.completedAt ? { completedAt: task.completedAt } : {}),
        providerUrl: `${config.baseUrl}/dashboard/tasks/${encodeURIComponent(task.id)}`,
        ...(isPersonal(task, personal) ? { personal: true as const } : {}),
        ...(config.guideAgents?.length && task.guide
          ? { guide: { id: task.guide.id, title: task.guide.title } }
          : {}),
      };
    }

    /** The row, or nothing when its status is unknown: one such task must not fail a whole list. */
    async function toListed(
      task: ShohinTask,
      personal: ReadonlySet<string>,
    ): Promise<PersonalTodo[]> {
      try {
        return [await toTodo(task, personal)];
      } catch (error) {
        if (!(error instanceof UnknownShohinStatusError)) {
          throw error;
        }
        // Lists are read often, so say it once per status.
        if (!reportedStatuses.has(error.status)) {
          reportedStatuses.add(error.status);
          params.warn?.(
            `${error.message}. Tasks with it are left out of lists (first: ${task.id})`,
          );
        }
        return [];
      }
    }

    async function getTask(id: string): Promise<ShohinTask | null> {
      try {
        const task = (await read("get_task", { taskId: id })).data as ShohinTask;
        return hidden(task) ? null : task;
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }
        throw error;
      }
    }

    const forAuthor = (author: TodoAuthor): Pick<TodoProvider, "update" | "createProject"> => ({
      async update(id, sent: TextPatch) {
        const task = await getTask(id);
        if (!task) {
          return null;
        }
        // A tick saves its own box, so it never replaces the text; the rest of the patch follows.
        const { previousDescription, tickItem, description, ...others } = sent;
        const patch: TodoPatch =
          tickItem || description === undefined ? others : { ...others, description };
        const own = await personalProjects();
        const personal: ReadonlySet<string> = new Set(own.map((project) => project.id));
        // Only its owner can write a personal task, so an agent let in writes with their token.
        const token = isPersonal(task, personal) ? personToken() : tokenOf(author);
        // Crossing changes who can see the task, so only the person makes that call; the Tasks panel
        // warns them first. An assistant with their token would skip the warning.
        const crosses =
          patch.projectId !== undefined &&
          // An Inbox task has no project already, so "no project" moves nothing.
          !(task.inbox && !patch.projectId) &&
          personal.has(patch.projectId) !== isPersonal(task, personal);
        if (crosses && author.kind !== "person") {
          throw new TodoError(
            "invalid-input",
            "only the person can move a task between a personal and a work project; ask them to move it in Tasks",
          );
        }
        // Shohin can refuse the move, and by then the other fields would already be saved.
        if (
          crosses &&
          Object.entries(patch).some(([key, value]) => key !== "projectId" && value !== undefined)
        ) {
          throw new TodoError(
            "invalid-input",
            "move the task between personal and work on its own, then change the rest",
          );
        }
        // Read first: a status this version doesn't know must stop the edit before any write.
        const shown = fromShohinStatus(task.status);
        // An Inbox or Planning task reads as `backlog`, so asking for that changes nothing.
        const target =
          patch.status === undefined || patch.status === shown
            ? undefined
            : shohinStatusOf(patch.status);
        const details: Record<string, unknown> = {
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.description !== undefined ? { description: patch.description || null } : {}),
          ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
          ...(patch.dueAt !== undefined ? { dueDate: patch.dueAt } : {}),
          ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
          ...(patch.links !== undefined ? { links: patch.links } : {}),
          ...(await assignmentArgs(patch, task)),
        };
        if (task.delegated && (patch.projectId !== undefined || Object.keys(details).length > 0)) {
          throw new TodoError(
            "invalid-input",
            "only its owner can edit this task; you can change its status or add a note",
          );
        }
        if (tickItem) {
          await run(token, "tick_task_item", { taskId: id, ...tickItem });
        }
        if (details.description !== undefined && previousDescription !== undefined) {
          // Shohin compares with what it stores, where no text is null.
          details.previousDescription =
            previousDescription === (task.description ?? "")
              ? task.description
              : previousDescription;
        }
        // Links go before any move Shohin can refuse: they are the work to look at, and Shohin
        // checks for them when the task goes into review.
        if (target !== undefined && details.links !== undefined) {
          await run(token, "update_task", { taskId: id, links: details.links });
          delete details.links;
        }
        let status = task.status as ShohinStatus;
        // Kept from the person's own Inbox without naming a project: it goes where their private
        // tasks go, because Shohin starts nothing outside a project.
        const starts = target !== undefined && target !== "backlog" && target !== "cancelled";
        const into =
          patch.projectId ??
          (task.inbox === "personal" && starts
            ? own.find((project) => project.isDefaultPersonal)?.id
            : undefined);
        // Shohin starts an Inbox task only once it has a project, so that move comes first. An
        // `inbox` status can't enter a project; "no project" leaves the task where it is.
        if (task.inbox && into) {
          if (target !== undefined && target !== "cancelled" && !isShohinTerminal(status)) {
            // In one call, so a refused start (no approved plan) leaves it in the Inbox.
            status = "todo";
          } else if (status === "inbox") {
            status = "backlog";
          }
          await run(token, "move_task", { taskId: id, projectId: into, status });
        }
        // The status walk is the step Shohin can refuse (open subtasks, prerequisites), so it
        // runs before the field edits.
        const work = { asked: false };
        if (target !== undefined) {
          await walkStatus(token, id, status, target, work);
        }
        if (Object.keys(details).length > 0) {
          await run(token, "update_task", { taskId: id, ...details });
        }
        if (patch.projectId !== undefined && !task.inbox) {
          const projectId = patch.projectId || (await requireDefaultProject());
          if (projectId !== task.projectId) {
            await run(token, "move_task", { taskId: id, projectId });
          }
        }
        const fresh = await getTask(id);
        return fresh ? reminded(await toTodo(fresh, personal), work.asked, author) : null;
      },

      async createProject(input) {
        const result = await run(tokenOf(author), "create_project", {
          name: input.name,
          kind: "internal",
          ...(await requesterArgs(author, input.ownerPerson)),
        });
        return toProject(result.data as ShohinProject, await memberPersonById());
      },
    });

    return {
      id: "todos-shohin",
      forAuthor,
      // Core before SDK contract 2.92 has no forAuthor: its edits are made as the service member.
      ...forAuthor({ kind: "operator" }),
      capabilities: () => capabilities,

      async list(query: PersonalQuery) {
        const groups = await matchGroups(query);
        if (groups?.length === 0) {
          return { items: [] };
        }
        const statuses = query.statuses?.flatMap((status) => toShohinStatus(status) ?? []);
        if (statuses && statuses.length === 0) {
          return { items: [] };
        }
        // Shohin leaves the Inbox out of lists unless asked. Suggestions wait there, for the person.
        if (
          person !== undefined &&
          agentId === undefined &&
          query.tag === SUGGESTED_TAG &&
          statuses?.includes("backlog")
        ) {
          statuses.push("inbox");
        }
        const args: Record<string, unknown> = {
          scope: scopeOf(person === undefined ? false : query.personal),
          sort: query.sort === "due" ? "due" : "updated",
          limit: Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT),
          ...(query.cursor ? { cursor: query.cursor } : {}),
          ...(groups ? { anyOf: groups } : {}),
          ...(statuses ? { status: statuses } : {}),
          ...(query.projectId ? { projectId: query.projectId } : {}),
          ...(query.tag ? { tag: query.tag } : {}),
          ...(query.dueBefore ? { dueBefore: query.dueBefore } : {}),
          ...(query.text ? { query: query.text.slice(0, 200) } : {}),
        };
        if (query.assigneePerson) {
          const id = await memberIdOf(config.people[query.assigneePerson]);
          if (!id) {
            return { items: [] };
          }
          args.assigneeId = id;
        }
        const page = (await read("list_tasks", args)).data as {
          tasks: ShohinTask[];
          nextCursor: string | null;
        };
        const personal = await personalIds();
        const rows = await Promise.all(
          page.tasks.filter((task) => !hidden(task)).map((task) => toListed(task, personal)),
        );
        const items = rows.flat();
        return page.nextCursor ? { items, nextCursor: page.nextCursor } : { items };
      },

      async get(id) {
        const task = await getTask(id);
        return task ? toTodo(task, await personalIds()) : null;
      },

      async create(input: TodoCreateRecord) {
        const target = shohinStatusOf(input.status);
        if (input.createdBy.kind === "agent" && input.ownerPerson && !input.projectId) {
          return createInInbox(input, input.ownerPerson);
        }
        if (!input.projectId && input.ownerPerson && !(await defaultProject())) {
          // With no shared default, it goes where the owner's private tasks go.
          const token = readToken(principalOf(input.ownerPerson), env);
          const { data } = await run(token, "list_projects", { scope: "personal" });
          const home = (data as ShohinProject[]).find((project) => project.isDefaultPersonal);
          if (home) {
            return view(input.ownerPerson).create({ ...input, projectId: home.id });
          }
        }
        const personal = await personalIds();
        const inPersonal = input.projectId !== undefined && personal.has(input.projectId);
        const token = inPersonal ? personToken() : tokenOf(input.createdBy);
        const args: Record<string, unknown> = {
          projectId: input.projectId ?? (await requireDefaultProject()),
          title: input.title,
          ...(input.description ? { description: input.description } : {}),
          status: target === "backlog" ? "backlog" : "todo",
          priority: input.priority,
          ...(input.dueAt ? { dueDate: input.dueAt } : {}),
          tags: input.tags,
          links: input.links,
          ...(inPersonal ? {} : await requesterArgs(input.createdBy, input.ownerPerson)),
          ...(await assignmentArgs(input)),
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        };
        const result: ShohinResult = await call(token, "create_task", args);
        if (!result.ok) {
          const existing = result.details?.resourceId;
          if (result.code === "IDEMPOTENCY_CONFLICT" && typeof existing === "string") {
            const replay = await getTask(existing);
            if (replay) {
              return { todo: await toTodo(replay, personal), created: false };
            }
          }
          throw failure("create_task", result);
        }
        const createdTask = result.data as ShohinTask;
        // A replay answers the stored row as it is now (todos contract). A walk cut short by a
        // crash is not resumed: that state can't be told apart from a later edit to the task.
        if (result.replayed) {
          const replay = (await getTask(createdTask.id)) ?? createdTask;
          return { todo: await toTodo(replay, personal), created: false };
        }
        const work = { asked: false };
        try {
          await walkStatus(token, createdTask.id, createdTask.status as ShohinStatus, target, work);
        } catch (error) {
          // The task exists by now, so failing would make the caller create it again. Shohin may
          // refuse the last step (an AI member can't sign off its own work): answer what it became.
          if (!(error instanceof TodoError && error.code === "invalid-input")) {
            throw error;
          }
          params.warn?.(
            `todos-shohin: created ${createdTask.id}, not yet ${target}: ${error.message}`,
          );
        }
        const fresh = target === createdTask.status ? createdTask : await getTask(createdTask.id);
        const todo = await toTodo(fresh ?? createdTask, personal);
        return { todo: reminded(todo, work.asked, input.createdBy), created: true };
      },

      async addNote(todoId, note: { author: TodoAuthor; text: string }) {
        const task = person === undefined ? null : await getTask(todoId);
        if (person !== undefined && task === null) {
          return null;
        }
        const inPersonal = task !== null && isPersonal(task, await personalIds());
        // An agent with its own member signs as that member; any other is named on the note, and so
        // is every agent on a personal task, which only its owner's token can write.
        const agentId =
          note.author.kind === "agent" && (inPersonal || !agentPrincipal(note.author))
            ? note.author.id
            : undefined;
        const token = inPersonal ? personToken() : tokenOf(note.author);
        const result = await call(token, "add_task_note", {
          taskId: todoId,
          body: note.text,
          ...(agentId ? { authorAgentId: agentId } : {}),
        });
        if (!result.ok) {
          if (result.code === "NOT_FOUND") {
            return null;
          }
          throw failure("add_task_note", result);
        }
        return toNote(result.data as ShohinNote);
      },

      async listNotes(todoId) {
        const task = await getTask(todoId);
        return (task?.notes ?? []).map(toNote);
      },

      async listProjects(visibility: TodoProjectVisibility) {
        const projects = await listVisibleProjects();
        if ("all" in visibility) {
          return projects;
        }
        return projects.filter((project) => project.ownerPerson === visibility.ownerPerson);
      },

      async getProject(id) {
        if (id === (await defaultProject())) {
          return null;
        }
        return (await listVisibleProjects()).find((project) => project.id === id) ?? null;
      },
    };

    async function listVisibleProjects(): Promise<LabelledProject[]> {
      const mine = await personalProjects();
      return [
        ...(await listOwnProjects()),
        ...mine.map((project) => ({
          id: project.id,
          name: project.name,
          ownerPerson: person ?? null,
          archived: project.status === "archived",
          personal: true as const,
          ...(project.isDefaultPersonal ? { isDefault: true as const } : {}),
          ...(project.description ? { description: project.description } : {}),
        })),
      ];
    }
  }

  /**
   * What an agent sees while it helps this person. Core asks for a view for each operation and
   * can't wait for one, so the person's switch is read once inside it, on first use. When it is
   * off, this is the plain provider.
   */
  function agentView(person: string, agentId: string): ShohinView {
    const plain = view();
    const open = view(person, agentId);
    let allowed: Promise<boolean> | undefined;
    const isIn = () =>
      (allowed ??= mayActFor({ ...params, env, owner: principalOf(person), agentId }));
    const pick = async () => ((await isIn()) ? open : plain);
    return {
      id: plain.id,
      capabilities: plain.capabilities,
      async list(query: PersonalQuery) {
        const chosen = await pick();
        // The plain provider has no personal side, so it would answer work tasks.
        return chosen === plain && query.personal ? { items: [] } : chosen.list(query);
      },
      get: async (id) => (await pick()).get(id),
      create: async (input) => (await pick()).create(input),
      update: async (id, patch) => (await pick()).update(id, patch),
      addNote: async (id, note) => (await pick()).addNote(id, note),
      listNotes: async (id) => (await pick()).listNotes(id),
      listProjects: async (visibility) => (await pick()).listProjects(visibility),
      getProject: async (id) => (await pick()).getProject(id),
      createProject: async (input) => (await pick()).createProject(input),
      forAuthor: (author) => ({
        update: async (id, patch) => (await pick()).forAuthor(author).update(id, patch),
        createProject: async (input) => (await pick()).forAuthor(author).createProject(input),
      }),
    };
  }

  return {
    ...view(),
    forPersonal({ person, agentId }) {
      if (!config.people[person]) {
        return undefined;
      }
      return agentId === undefined ? view(person) : agentView(person, agentId);
    },
  };
}
