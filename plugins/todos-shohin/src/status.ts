import type { TodoStatus } from "wednesdayai/plugin-sdk";

// Shohin has no `blocked` status: it derives blocked from dependencies, so the contract's
// `blocked` is not offered (capabilities) and is refused as `unsupported` by the service.
export type ShohinStatus = "backlog" | "todo" | "in-progress" | "in-review" | "done" | "cancelled";

export const SHOHIN_TODO_STATUSES: TodoStatus[] = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "cancelled",
];

const TO_SHOHIN: Partial<Record<TodoStatus, ShohinStatus>> = {
  backlog: "backlog",
  todo: "todo",
  in_progress: "in-progress",
  in_review: "in-review",
  done: "done",
  cancelled: "cancelled",
};

export function toShohinStatus(status: TodoStatus): ShohinStatus | undefined {
  return TO_SHOHIN[status];
}

export function fromShohinStatus(status: string): TodoStatus {
  switch (status) {
    case "in-progress":
      return "in_progress";
    case "in-review":
      return "in_review";
    case "backlog":
    case "todo":
    case "done":
    case "cancelled":
      return status;
    default:
      throw new Error(`todos-shohin: unknown Shohin status "${status}"`);
  }
}

// Shohin's ALLOWED_TRANSITIONS (types/work-planning.ts). Terminal statuses leave only
// through reopen_task, which lands on `todo`.
const EDGES: Record<ShohinStatus, ShohinStatus[]> = {
  backlog: ["todo", "cancelled"],
  todo: ["backlog", "in-progress", "cancelled"],
  "in-progress": ["todo", "in-review", "cancelled"],
  "in-review": ["in-progress", "done", "cancelled"],
  done: [],
  cancelled: [],
};

export const isShohinTerminal = (status: ShohinStatus): boolean =>
  status === "done" || status === "cancelled";

/**
 * The shortest transition path from `from` (non-terminal) to `to`, excluding `from`.
 * The contract allows any status change; Shohin enforces a workflow, so the provider walks it.
 */
export function transitionPath(from: ShohinStatus, to: ShohinStatus): ShohinStatus[] {
  if (from === to) {
    return [];
  }
  const previous = new Map<ShohinStatus, ShohinStatus>();
  const queue: ShohinStatus[] = [from];
  while (queue.length > 0) {
    const current = queue.shift() as ShohinStatus;
    for (const next of EDGES[current]) {
      if (next === from || previous.has(next)) {
        continue;
      }
      previous.set(next, current);
      if (next === to) {
        const path: ShohinStatus[] = [];
        let step: ShohinStatus = to;
        while (step !== from) {
          path.unshift(step);
          step = previous.get(step) ?? from;
        }
        return path;
      }
      queue.push(next);
    }
  }
  throw new Error(`todos-shohin: no transition path from ${from} to ${to}`);
}
