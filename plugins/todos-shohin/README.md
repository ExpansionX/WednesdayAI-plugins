# @wednesdayai/todos-shohin

A todos provider (core ADR 2712) that keeps WednesdayAI Tasks in a [Shohin](https://shohin.app)
organization through Shohin's MCP endpoint. Every Tasks surface (the agent `todos` tool, the
Tasks panel, Needs you, the glance widget) reads and writes Shohin; the board, epics and time
tracking stay in Shohin itself.

Needs WednesdayAI 0.6.6 or later (the first published release with the todos SDK) and Shohin with PRs
#168 and #169.

## Install

```sh
wednesdayai plugins install @wednesdayai/todos-shohin
```

```json
{
  "plugins": {
    "slots": { "todos": "todos-shohin" },
    "entries": {
      "todos-shohin": {
        "enabled": true,
        "config": {
          "baseUrl": "https://shohin.app",
          "service": { "email": "wednesdayai@example.com", "tokenEnv": "SHOHIN_TOKEN_SERVICE" },
          "people": {
            "alice": { "email": "alice@example.com", "tokenEnv": "SHOHIN_TOKEN_ALICE" }
          }
        }
      }
    }
  }
}
```

| Key                | Meaning                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`          | Shohin's address. Must be https; plain http is accepted only for localhost.                                                                     |
| `service`          | A Shohin member kept for WednesdayAI. Reads go through it, and tasks that belong to no person (an agent's own work) are created as it.             |
| `people.<person>`  | Each person key from your identity links, with their Shohin email and the env var holding their Shohin API token.                                  |
| `defaultProjectId` | Optional. The Shohin project for tasks created without a project. Unset: the provider creates a `WednesdayAI tasks` project as the service member. |
| `timeoutMs`        | Optional. Per request, default 15000.                                                                                                              |

Tokens are Shohin `user` API tokens (`shn_…`, read-write), one per member, made under
**Settings → Account → MCP API Tokens**. Put them in the gateway environment (for example
`~/.openclaw/.env`). Config only names the variables. The gateway reads `.env` only at startup,
so restart the gateway after rotating a token.

## How Shohin maps onto Tasks

- **Owner.** A task belongs to the person whose token created it. When an agent creates a task
  for a person, the provider uses that person's token. Tasks made in Shohin by a member not in
  `people`, and tasks the service member made, have no owner.
- **Projects.** Tasks live in organization projects (never personal ones), so the service member
  can read them. Tasks in the default project show no project in Tasks.
- **Statuses.** Shohin has no `blocked` status (it derives blocked from dependencies), so Tasks
  offers the other six and refuses `blocked`. The provider walks Shohin's allowed transitions.
- **Epics, subtasks and time** stay Shohin features.

## Tests

`pnpm test` runs the unit tests. The conformance suite runs against a live Shohin dev server
when `SHOHIN_CONFORMANCE_URL`, `SHOHIN_CONFORMANCE_DIR` and `SHOHIN_CONFORMANCE_DATABASE_URL`
are set (see `src/provider.shohin.integration.test.ts`).
