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
import type { ShohinCall, ShohinFail, ShohinResult } from "./shohin-client.ts";
import {
  fromShohinStatus,
  isShohinTerminal,
  SHOHIN_TODO_STATUSES,
  toShohinStatus,
  transitionPath,
  type ShohinStatus,
} from "./status.ts";

// ADR 2712 provider over Shohin's MCP tools. Ownership (owner decision 2026-12-19): a task's
// ownerPerson is the configured person whose token created it; tasks the service member
// created are unowned (ownerPerson null). Reads go through the service member, which sees
// every organization project; nothing lives in personal projects. The default project is the
// "no project" bucket: its tasks report no projectId and it is never listed.

const DEFAULT_PROJECT_NAME = "WednesdayAI tasks";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
// Order along Shohin's forward path; cancelled is reachable from any open status.
const FORWARD_RANK: Record<ShohinStatus, number> = {
  backlog: 0,
  todo: 1,
  "in-progress": 2,
  "in-review": 3,
  done: 4,
  cancelled: 4,
};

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
  assigneeAgentId: string | null;
  tags: string[];
  links: TodoLink[];
  notes?: ShohinNote[];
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
  createdById: string;
};
type AssigneeOption = { id: string | null; email: string | null };

const INVALID_INPUT_CODES = new Set([
  "INVALID_ARGUMENTS",
  "INVALID_ASSIGNMENT",
  "INVALID_TRANSITION",
  "INVALID_FILTER",
  "INVALID_CURSOR",
  "INVALID_PARENT",
  "INVALID_RELATION",
  "UNRESOLVED_PREREQUISITES",
  "INCOMPLETE_SUBTASKS",
  "CROSS_SCOPE_DEPENDENCY",
]);

function failure(tool: string, result: ShohinFail): Error {
  if (result.code === "NOT_FOUND") {
    return new TodoError("not-found", `${tool}: ${result.error}`);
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

export function createShohinTodoProvider(params: {
  config: TodosShohinConfig;
  call: ShohinCall;
  env?: NodeJS.ProcessEnv;
}): TodoProvider {
  const { config, call } = params;
  const env = params.env ?? process.env;
  const personByEmail = new Map(
    Object.entries(config.people).map(([person, entry]) => [entry.email, person]),
  );
  let memberIdByEmail: Map<string, string> | undefined;
  let defaultProjectId: Promise<string> | undefined;

  const serviceToken = () => readToken(config.service, env);
  const principalOf = (person: string): ShohinPrincipalConfig => {
    const entry = config.people[person];
    if (!entry) {
      throw new TodoError("invalid-input", `todos-shohin: person "${person}" has no Shohin token`);
    }
    return entry;
  };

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
  // every restart) lands on the same one without a lookup by name.
  function defaultProject(): Promise<string> {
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
        defaultProjectId = undefined;
        throw error;
      });
    return defaultProjectId;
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

  async function serviceMemberId(): Promise<string | undefined> {
    return (await membersByEmail()).get(config.service.email);
  }

  async function memberIdOf(person: string): Promise<string | undefined> {
    const email = config.people[person]?.email;
    if (!email) {
      return undefined;
    }
    const members = await membersByEmail();
    return members.get(email) ?? (await membersByEmail(true)).get(email);
  }

  async function requireMemberId(person: string): Promise<string> {
    const id = await memberIdOf(person);
    if (!id) {
      throw new TodoError(
        "unknown-assignee",
        `todos-shohin: "${person}" is not a configured member of the Shohin organization`,
      );
    }
    return id;
  }

  const personOf = (who: ShohinPerson): string | undefined =>
    who ? personByEmail.get(who.email.toLowerCase()) : undefined;

  async function toTodo(task: ShohinTask): Promise<Todo> {
    const owner = personOf(task.createdBy);
    const assigneePerson = personOf(task.assignee);
    const defaultId = await defaultProject();
    const createdBy: TodoAuthor = owner ? { kind: "person", id: owner } : { kind: "system" };
    return {
      id: task.id,
      title: task.title,
      ...(task.description ? { description: task.description } : {}),
      status: fromShohinStatus(task.status),
      priority: task.priority,
      ownerPerson: owner ?? null,
      ...(assigneePerson ? { assigneePerson } : {}),
      ...(task.assigneeAgentId ? { assigneeAgent: task.assigneeAgentId } : {}),
      ...(task.projectId !== defaultId ? { projectId: task.projectId } : {}),
      tags: task.tags,
      ...(task.dueDate ? { dueAt: task.dueDate } : {}),
      links: task.links ?? [],
      createdBy,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      ...(task.completedAt ? { completedAt: task.completedAt } : {}),
      providerUrl: `${config.baseUrl}/dashboard/tasks/${encodeURIComponent(task.id)}`,
    };
  }

  async function getTask(id: string): Promise<ShohinTask | null> {
    try {
      return (await runService("get_task", { taskId: id })).data as ShohinTask;
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  function shohinStatusOf(status: TodoStatus): ShohinStatus {
    const mapped = toShohinStatus(status);
    if (!mapped) {
      throw new TodoError("unsupported", `todos-shohin: Shohin has no "${status}" status`);
    }
    return mapped;
  }

  async function walkStatus(taskId: string, from: ShohinStatus, to: ShohinStatus): Promise<void> {
    let current = from;
    if (current === to) {
      return;
    }
    if (isShohinTerminal(current)) {
      await runService("reopen_task", { taskId });
      current = "todo";
    }
    for (const step of transitionPath(current, to)) {
      await runService("transition_task", { taskId, status: step });
    }
  }

  async function assignmentArgs(
    patch: { assigneePerson?: string | null; assigneeAgent?: string | null },
    current?: ShohinTask,
  ): Promise<Record<string, unknown>> {
    if (patch.assigneePerson) {
      return { assigneeId: await requireMemberId(patch.assigneePerson) };
    }
    if (patch.assigneeAgent) {
      return { assigneeAgentId: patch.assigneeAgent };
    }
    // Shohin holds one assignment slot: clearing it for the kind that is not set would
    // unassign the other kind.
    const clearsPerson = patch.assigneePerson === null && Boolean(current?.assignee);
    const clearsAgent = patch.assigneeAgent === null && Boolean(current?.assigneeAgentId);
    return clearsPerson || clearsAgent ? { assigneeId: null } : {};
  }

  // A create that failed mid-walk leaves its task short of the target; the retry finishes it.
  // It only moves forward: a task someone has since moved back or past the target is left as is.
  async function finishCreate(task: ShohinTask, target: ShohinStatus): Promise<ShohinTask> {
    const status = task.status as ShohinStatus;
    if (status === target || isShohinTerminal(status)) {
      return task;
    }
    if (target !== "cancelled" && FORWARD_RANK[status] >= FORWARD_RANK[target]) {
      return task;
    }
    await walkStatus(task.id, status, target);
    return (await getTask(task.id)) ?? task;
  }

  async function anyOfGroups(
    visibility: TodoListQuery["visibility"],
  ): Promise<Array<Record<string, string>> | "all" | "none"> {
    if ("all" in visibility) {
      return "all";
    }
    const groups: Array<Record<string, string>> = [];
    if (visibility.ownerPerson) {
      const id = await memberIdOf(visibility.ownerPerson);
      if (id) {
        groups.push({ createdById: id });
      }
    }
    if (visibility.assigneePerson) {
      const id = await memberIdOf(visibility.assigneePerson);
      if (id) {
        groups.push({ assigneeId: id });
      }
    }
    if (visibility.unownedAssigneeAgent) {
      const serviceId = await serviceMemberId();
      if (serviceId) {
        groups.push({ createdById: serviceId, assigneeAgentId: visibility.unownedAssigneeAgent });
      }
    }
    return groups.length > 0 ? groups : "none";
  }

  const capabilities: TodoProviderCapabilities = {
    statuses: SHOHIN_TODO_STATUSES,
    notes: true,
    tags: true,
    projects: true,
  };

  return {
    id: "todos-shohin",
    capabilities: () => capabilities,

    async list(query) {
      const groups = await anyOfGroups(query.visibility);
      if (groups === "none") {
        return { items: [] };
      }
      const statuses = query.statuses?.flatMap((status) => toShohinStatus(status) ?? []);
      if (statuses && statuses.length === 0) {
        return { items: [] };
      }
      const args: Record<string, unknown> = {
        sort: query.sort === "due" ? "due" : "updated",
        limit: Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT),
        ...(query.cursor ? { cursor: query.cursor } : {}),
        ...(groups === "all" ? {} : { anyOf: groups }),
        ...(statuses ? { status: statuses } : {}),
        ...(query.projectId ? { projectId: query.projectId } : {}),
        ...(query.tag ? { tag: query.tag } : {}),
        ...(query.assigneeAgent ? { assigneeAgentId: query.assigneeAgent } : {}),
        ...(query.dueBefore ? { dueBefore: query.dueBefore } : {}),
        ...(query.text ? { query: query.text.slice(0, 200) } : {}),
      };
      if (query.assigneePerson) {
        const id = await memberIdOf(query.assigneePerson);
        if (!id) {
          return { items: [] };
        }
        args.assigneeId = id;
      }
      const page = (await runService("list_tasks", args)).data as {
        tasks: ShohinTask[];
        nextCursor: string | null;
      };
      const items = await Promise.all(page.tasks.map(toTodo));
      return page.nextCursor ? { items, nextCursor: page.nextCursor } : { items };
    },

    async get(id) {
      const task = await getTask(id);
      return task ? toTodo(task) : null;
    },

    async create(input: TodoCreateRecord) {
      const target = shohinStatusOf(input.status);
      const token = input.ownerPerson
        ? readToken(principalOf(input.ownerPerson), env)
        : serviceToken();
      const args: Record<string, unknown> = {
        projectId: input.projectId ?? (await defaultProject()),
        title: input.title,
        ...(input.description ? { description: input.description } : {}),
        status: target === "backlog" ? "backlog" : "todo",
        priority: input.priority,
        ...(input.dueAt ? { dueDate: input.dueAt } : {}),
        tags: input.tags,
        links: input.links,
        ...(await assignmentArgs(input)),
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      };
      const result: ShohinResult = await call(token, "create_task", args);
      if (!result.ok) {
        const existing = result.details?.resourceId;
        if (result.code === "IDEMPOTENCY_CONFLICT" && typeof existing === "string") {
          const replay = await getTask(existing);
          if (replay) {
            return { todo: await toTodo(await finishCreate(replay, target)), created: false };
          }
        }
        throw failure("create_task", result);
      }
      const createdTask = result.data as ShohinTask;
      if (result.replayed) {
        const replay = (await getTask(createdTask.id)) ?? createdTask;
        return { todo: await toTodo(await finishCreate(replay, target)), created: false };
      }
      await walkStatus(createdTask.id, createdTask.status as ShohinStatus, target);
      const fresh = target === createdTask.status ? createdTask : await getTask(createdTask.id);
      return { todo: await toTodo(fresh ?? createdTask), created: true };
    },

    async update(id, patch: TodoPatch) {
      const task = await getTask(id);
      if (!task) {
        return null;
      }
      const target = patch.status === undefined ? undefined : shohinStatusOf(patch.status);
      // The status walk is the step Shohin can refuse (open subtasks, prerequisites), so it
      // runs before the field edits.
      if (target !== undefined) {
        await walkStatus(id, task.status as ShohinStatus, target);
      }
      const details: Record<string, unknown> = {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description || null } : {}),
        ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
        ...(patch.dueAt !== undefined ? { dueDate: patch.dueAt } : {}),
        ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
        ...(patch.links !== undefined ? { links: patch.links } : {}),
        ...(await assignmentArgs(patch, task)),
      };
      if (Object.keys(details).length > 0) {
        await runService("update_task", { taskId: id, ...details });
      }
      if (patch.projectId !== undefined) {
        const projectId = patch.projectId || (await defaultProject());
        if (projectId !== task.projectId) {
          await runService("move_task", { taskId: id, projectId });
        }
      }
      const fresh = await getTask(id);
      return fresh ? toTodo(fresh) : null;
    },

    async addNote(todoId, note: { author: TodoAuthor; text: string }) {
      const person = note.author.kind === "person" ? note.author.id : undefined;
      // A person's note is written with their own token, so Shohin records them as its author.
      const token = person ? readToken(principalOf(person), env) : serviceToken();
      const agentId = note.author.kind === "agent" ? note.author.id : undefined;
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
      const projects = await listOwnProjects();
      if ("all" in visibility) {
        return projects;
      }
      return projects.filter((project) => project.ownerPerson === visibility.ownerPerson);
    },

    async getProject(id) {
      if (id === (await defaultProject())) {
        return null;
      }
      return (await listOwnProjects()).find((project) => project.id === id) ?? null;
    },

    async createProject(input) {
      const token = input.ownerPerson
        ? readToken(principalOf(input.ownerPerson), env)
        : serviceToken();
      const result = await run(token, "create_project", { name: input.name, kind: "internal" });
      return toProject(result.data as ShohinProject, await memberPersonById());
    },
  };

  function toNote(note: ShohinNote): TodoNote {
    const person = personOf(note.author);
    const author: TodoAuthor = note.authorAgentId
      ? { kind: "agent", id: note.authorAgentId }
      : person
        ? { kind: "person", id: person }
        : { kind: "operator" };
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

  function toProject(project: ShohinProject, personById: Map<string, string>): TodoProject {
    return {
      id: project.id,
      name: project.name,
      ownerPerson: personById.get(project.createdById) ?? null,
      archived: project.status === "archived",
    };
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
}
