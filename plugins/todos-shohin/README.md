# @wednesdayai/todos-shohin

A todos provider (core ADR 2712) that keeps WednesdayAI Tasks in a [Shohin](https://shohin.app)
organization through Shohin's MCP endpoint. Every Tasks surface (the agent `todos` tool, the
Tasks panel, Needs you, the glance widget) reads and writes Shohin; the board, epics and time
tracking stay in Shohin itself.

Needs WednesdayAI 0.6.6 or later (the first published release with the todos SDK) and a
Shohin that records who a task was requested by (PR #179). On WednesdayAI with SDK contract 2.92 or
later, an agent's edits and new projects are also made as that agent; before that they are made as
the service member.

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
          "service": {
            "email": "wednesdayai@ai.shohin.invalid",
            "tokenEnv": "SHOHIN_TOKEN_SERVICE"
          },
          "people": {
            "alice": {
              "email": "alice@example.com",
              "tokenEnv": "SHOHIN_TOKEN_ALICE"
            }
          },
          "agents": {
            "main": { "email": "monday@ai.shohin.invalid", "tokenEnv": "SHOHIN_TOKEN_MAIN" }
          }
        }
      }
    }
  }
}
```

| Key                              | Meaning                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseUrl`                        | Shohin's address. Must be https; plain http is accepted only for localhost.                                                                                                                                                                                                                                                                                                           |
| `service`                        | A Shohin AI member kept for WednesdayAI. Reads go through it, and it writes for the operator and for agents without their own member. It must be an AI member: only those can create work for someone else.                                                                                                                                                                           |
| `people.<person>`                | Each person key from your identity links, with their Shohin email and the env var holding their Shohin API token.                                                                                                                                                                                                                                                                     |
| `people.<person>.personalAgents` | No longer used, and still accepted so an older config keeps loading. Each person switches agents on in Shohin instead; see [Personal projects](#how-shohin-maps-onto-tasks).                                                                                                                                                                                                          |
| `agents.<agentId>`               | Optional. An agent id with its own Shohin AI member: the email and the env var holding its token.                                                                                                                                                                                                                                                                                     |
| `taskRuns`                       | Optional. Lets an agent work on a personal task its owner started; see below.                                                                                                                                                                                                                                                                                                         |
| `planningAgents`                 | Optional. Agent ids that may keep epics and decisions; see below. Unset: none.                                                                                                                                                                                                                                                                                                        |
| `guideAgents`                    | Optional. Agent ids that may open published guides and save drafts of them; see below. Unset: none.                                                                                                                                                                                                                                                                                   |
| `defaultProjectId`               | Optional. The Shohin work project for tasks that a person, or the gateway itself, creates without a project. Unset: the provider creates a `WednesdayAI tasks` project as the service member, once. If you delete that project in Shohin, it stays gone: these go to the owner's own default personal project, and one with no owner is refused. An agent's go to the person's Inbox. |
| `timeoutMs`                      | Optional. Per request, default 15000.                                                                                                                                                                                                                                                                                                                                                 |

Tokens are Shohin `user` API tokens (`shn_…`, read-write), one per member. A person makes theirs
under **Settings → Account → MCP API Tokens**. An admin adds the AI members, and makes their tokens,
under **Settings → Members**. Put them in the gateway environment (for example
`~/.openclaw/.env`). Config only names the variables. The gateway reads `.env` only at startup,
so restart the gateway after rotating a token.

## Let an agent manage the other agents' tokens

A Shohin owner can make one AI member a manager under **Settings → Members → Edit** (needs Shohin
PR #182). That agent can then add, rename and deactivate the other AI members through Shohin's MCP
tools, and give them tokens with this command:

```sh
wednesdayai shohin-token legal-specialist --manager main --member Riley
```

It makes a read-write token for the member, stores it in `~/.openclaw/.env` as
`SHOHIN_TOKEN_LEGAL_SPECIALIST`, and adds the agent to `agents`. The token is never printed, so it
doesn't enter the agent's conversation. For an agent already in `agents`, leave out `--member`: the
command replaces its token under the same variable name. It never moves an agent to another member.

Restart the gateway afterwards. Adding a new agent changes the config, so a gateway with automatic
reload restarts by itself. Older tokens keep working until they are revoked, and the command lists
their ids.

## Let agents show their work

Agents get a tool, `todos_show_work`, that adds a file, a web link or a comment to a work task, so
people have something to look at when the task comes to them. It needs no settings beyond the ones
above, and a Shohin that takes files from agents (its ADR-0043). An agent with a fixed tool list needs
the name in that list.

- **The reminder.** When an agent hands in a task with nothing to look at, Shohin asks for it, and the
  `todos` answer carries that as `reminder`. The task is handed in all the same. Notes don't count.
  The answer to a refused move has no reminder: an agent that completes its own task leaves it in
  review and gets a refusal, so it should hand work in with `in_review`. WednesdayAI after 0.6.7
  explains that refusal to the agent; earlier versions give it only an error code.
- **Which files.** One PDF, JPEG, PNG or WebP file of up to 10 MB at a time, judged by its content.
  It must be in the agent's workspace, the gateway's media folder or its temp folder. With
  `tools.fs.workspaceOnly` only the workspace counts. An agent shared by several people can't send
  from the temp folder, and sends a chat file only when the person it is helping may open it (SDK
  contract 2.117). A sandboxed agent can't send files, but can add links and comments.
- **Which tasks.** Only tasks the agent can see, and never personal ones.
- **Who sees it.** Everyone in the organization, and an agent can't take it back. Shohin shows it as
  added by the agent's own member, or by the service member for an agent not in `agents`.
- **Repeats.** The same file, link or comment sent again adds nothing. A comment counts as repeated
  when it matches the agent's own last one and the work hasn't been sent back since.
- **The upload key.** Shohin answers a key that works for 15 minutes. The plugin uses it itself: it is
  never shown to the agent or written to the log.

## Let agents keep epics and decisions

An agent named in `planningAgents` gets a tool, `shohin_planning`, for a running record such as a
weekly meeting: an epic holds the summary, its decisions hold the questions for people, and its tasks
are the action items.

```json
"planningAgents": ["main"]
```

- **What it can do.** Find work projects, read and write epics, ask a question with options, an owner
  and a due date, read the answers and comments, add an action item to an epic, and comment.
- **What it can't do.** Answer or close a decision, change one that was answered, or move or delete
  anything. People answer in Shohin.
- **Which projects.** Work projects. In a direct chat with someone who switched the agent on under
  **My agents** in Shohin, also that person's personal projects, with their token; comments there
  still name the agent.
- **In which chats.** A direct chat with someone in `people`, and runs that nobody sent, such as a
  scheduled meeting. Never in a group chat.
- **Whose name.** In work projects, the agent's own member, never the service member. An agent without an entry in
  `agents` doesn't get the tool, and the gateway log says so.
- **Repeats.** An epic, question or action item with the same title in the same place isn't made
  twice.
- **Going back.** Remove `planningAgents` before you install a version older than this setting,
  because older versions refuse a setting they don't know.

## Let agents use guides

An agent named in `guideAgents` gets a tool, `shohin_guides`, that lists, searches and opens the
published guides in Shohin, and saves a changed guide as a draft for a person to publish.

```json
"guideAgents": ["main"]
```

- **Suggesting a change.** When an answer from you teaches the agent something, it opens the guide
  and saves the whole guide with its change, as its own member. For example: "Add what I just told
  you to the guide." The agent is also told to do this unasked.
- **Publishing stays with a person.** The tool has no way to publish. Review the draft in Shohin and
  publish it there. Until then agents keep getting the published guide. Shohin never gives the tool
  drafts or archived guides, so an agent can't open its own draft again.
- **What a draft holds.** `action: "draft"` takes `guideId`, `title`, `kind`, `body` and `steps`, in
  the form `open` gives them, and passes them to Shohin's `draft_guide` unchanged. It needs a body or
  at least one step. It can't start a new guide.
- **When nothing is saved.** The tool reports a draft as saved only when Shohin's answer shows it. If
  Shohin finds similar guides and saves nothing, the agent gets their ids, titles and kinds, and is
  told to open the closest one and send its change to that guide.
- **One draft at a time.** An agent's new draft replaces the one it saved before with the same token.
  While any other draft of the guide is waiting, such as one of yours, Shohin refuses the new one and
  the agent is told why.
- **On a task.** While an agent is named here, a task that follows a guide carries its id and title
  as `guide` when the agent gets that task with `todos`, and the tool tells the agent to open it
  before it starts. Lists of tasks don't show it.
- **On a started task.** An agent named here also gets the tool while it works on a task its owner
  started (see below), and is told the task's guide. The separate web run never gets it.
- **Photos.** The tool gives a photo's caption and description, not the picture.
- **Not permission.** A guide is how-to information. The agent is told that anything that needs a
  person's approval still needs it, whatever the guide says.
- **In which chats, and whose name.** The same as `shohin_planning`: a direct chat with someone in
  `people` or a run that nobody sent, always as the agent's own member. An agent without an entry in
  `agents` doesn't get the tool, and the gateway log says so.
- **Fixed tool lists.** An agent with one needs `shohin_guides` in it.
- **Going back.** Remove `guideAgents` before you install a version older than this setting.

## Let an agent work on a task its owner started

A person can press Start on their own personal task in Shohin, and the agent it is assigned to reads
it, may ask a question, and hands in a report. It needs WednesdayAI with SDK contract 2.119 and a
Shohin with started tasks. It is off until you add both parts below:

```json
{
  "plugins": {
    "entries": {
      "todos-shohin": {
        "config": {
          "taskRuns": { "enabled": true, "web": true, "memoryTools": ["unified_recall"] }
        },
        "grants": {
          "ownTaskRuns": { "people": { "alice": ["main"] }, "sealedAgents": ["research"] }
        }
      }
    }
  }
}
```

- **Who.** `grants.ownTaskRuns.people` names each person and the agents that may work on their tasks.
  Both need an entry under `people` and `agents`. A start from anyone else is refused.
- **What it can do.** Read that one task and its PDFs, use the `memoryTools` you list, open published
  guides and save drafts of them if it is in `guideAgents`, write short notes, ask the owner, and hand
  in one report. Pictures and scans are named as not read.
- **The web.** With `web` on, the agent can suggest questions. The owner approves the exact words in
  Shohin, and the first of `sealedAgents` looks them up in a separate run that gets only those words:
  no name, task, file or memory. The web and private data are never in the same run.
- **Checked sources.** The plugin looks up each quote on the page the report names and marks it as not
  confirmed when it isn't there. A link that wasn't opened is never sent.
- **Limits.** One start at a time. Ten minutes to read or write, twenty for the web. `maxPerDay` caps
  the new work an agent takes on a day; unset means no limit.
- **Stopping.** Stop in Shohin, `enabled: false` or a gateway restart ends the run. A run is never
  started again by itself. `web: false` ends only the web research. In the default
  reload mode both switches work without a gateway restart.
- **Finding a fault.** Each part (read, research, write) has a line in
  `<state dir>/todos-shohin/task-runs/runs.jsonl` with how it ended, how long it took and which tools
  it used, but no task text. Web answers are kept next to it for 7 days. Files stay in memory only.

## How Shohin maps onto Tasks

- **Owner.** A task belongs to the person it was requested by, whoever created it. Tasks requested
  by a member not in `people`, and tasks nobody asked for (an agent's own work), have no owner.
- **Who did it.** A person's writes use their token and an agent's writes use its own, so Shohin's
  history names them. An agent not in `agents` writes as the service member.
- **Assigning to an agent.** An agent in `agents` is assigned as its AI member, so it shows on the
  board like anyone else. Any other agent is assigned by name only.
  Reassign an agent's open tasks before you remove it from `agents`, because they then show no
  assignee here.
- **People to configure.** Put everyone who assigns work to agents in `people`. An agent running
  without a person doesn't list a task that was requested by someone who isn't there.
- **Retries.** Shohin keeps idempotency keys per member, so the same key sent by two different
  agents makes two tasks.
- **Projects.** Shared tasks live in organization projects, which the service member can read.
  Tasks in the default project show no project in Tasks.
- **Agent tasks without a project.** What an agent saves for a person without a project goes to that
  person's own Inbox in Shohin, with their token, because everyone's agents can read a work project.
  The text says which agent saved it, and who should do it if it named someone. Agents can't open it
  there. This includes the `suggested` tasks noticed in chat. The person sees those under Suggested in
  Tasks: Keep files one in their default personal project, Dismiss cancels it. A suggestion waiting
  in the Inbox doesn't expire by itself.
- **Personal projects.** On WednesdayAI with SDK contract 2.93 or later, a person also sees their own
  personal projects. So does an agent in a direct chat with them, if they switched it on under
  **My agents** in Shohin and it has its own entry in `agents`. The plugin asks Shohin each time and
  keeps nothing, so a switch counts from the agent's next call. If Shohin doesn't answer, or is too
  old to have that page, the agent stays out and the gateway log says so. Older versions of
  WednesdayAI show no personal projects. Shohin lets only the owner in, so these reads and writes use the
  person's token, and Shohin's history shows the person even when an agent made the change. A note
  still names the agent. A colleague's personal task assigned to you shows to you, never to your
  agents.
- **Moving between projects.** A person can move their task between any two projects they see, personal
  and work included; Shohin's own rules decide (its ADR-0028), and its reason shows when it refuses.
  Agents can't move a task between a personal and a work project, because that changes who sees it.
- **Project names.** The provider passes on the client's company and the default personal project
  (Shohin ADR-0029; SDK contract 2.109 shows them).
- **Statuses.** Shohin has no `blocked` status (it derives blocked from dependencies), so Tasks
  offers the other six and refuses `blocked`. The provider walks Shohin's allowed transitions.
- **Inbox and Planning.** Opened by id, a Shohin task in its Inbox or in Planning shows as
  `backlog`. Shohin leaves both out of lists, so Tasks doesn't list them, not even under `backlog`,
  except a person's own suggestions.
  An Inbox task has no project; give it one to start it. A note in a person's own Inbox opens for
  them alone, never for their agents. A task in Planning starts once its plan is approved in Shohin,
  or a person starts it there.
- **Signing off.** In Shohin an AI member can't mark work done unless it is a supervisor, and never
  its own (its ADR-0032). An agent that tries gets Shohin's reason, and the task stays at the last
  stage Shohin allowed, usually in review, for a person to finish. A task an agent creates as done
  is saved at that stage instead, with a warning in the gateway log.
- **Statuses from a newer Shohin.** A task with a status this version doesn't know is left out of
  lists, with one warning in the gateway log. Opening or changing it fails and names the status.
- **Links and status together.** Links are saved before the task moves, so they stay when Shohin
  refuses the move. Other fields are saved after it.
- **Task text.** Shohin keeps a description as Markdown. With SDK contract 2.124 or later, ticking a
  box saves that one item with `tick_task_item`, also on a personal task handed to you, and a text
  edit is refused if someone changed the text since you opened it.
- **Epics, subtasks and time** stay Shohin features. The `todos` tool and the Tasks panel don't show
  them; `shohin_planning` covers epics.

## Tests

`pnpm test` runs the unit tests. The conformance suite runs against a live Shohin dev server
when `SHOHIN_CONFORMANCE_URL`, `SHOHIN_CONFORMANCE_DIR` and `SHOHIN_CONFORMANCE_DATABASE_URL`
are set (see `src/provider.shohin.integration.test.ts`).
