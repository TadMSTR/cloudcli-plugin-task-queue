# cloudcli-plugin-task-queue

[![Built with Claude Code](https://img.shields.io/badge/Built_with-Claude_Code-6B57FF?logo=claude&logoColor=white)](https://claude.ai/code)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A CloudCLI tab plugin that gives [task-queue-mcp](https://github.com/TadMSTR/task-queue-mcp) a browser UI. View, filter, and act on agent tasks — approve, park, amend, cancel, and launch a session — without leaving the editor.

**This plugin is a front end. It does nothing on its own**: `task-queue-mcp` owns the queue, and every mutation this plugin makes is proxied to that server's control API.

## Requirements

- **[task-queue-mcp](https://github.com/TadMSTR/task-queue-mcp)** — the queue backend. This plugin is a UI for it and does nothing without it.
- **CloudCLI** ([claudecodeui](https://github.com/siteboon/claudecodeui)) with permission-gated plugin env passthrough — see [How the plugin receives its env vars](#how-the-plugin-receives-its-env-vars).
- **Node.js 20+**

## Architecture

Four moving parts. **Every read and every write goes through task-queue-mcp's HTTP API** (since v0.11.0, which needs task-queue-mcp v0.11.0 or later). The backend only watches the queue directory to learn *when* to re-read.

```mermaid
flowchart LR
  UI["Plugin UI<br/>dist/index.js"] -->|api.rpc| BE["Plugin backend<br/>dist/server.js"]
  BE -->|"GET /tasks, GET /tasks/:id<br/>X-Task-Queue-Token"| MCP["task-queue-mcp<br/>HTTP API :8485"]
  BE -->|"POST /tasks/:id/*<br/>X-Task-Queue-Token"| MCP
  MCP -->|validated read / write| Q[("Task queue<br/>*.yml")]
  Q -.->|"fs.watch: change trigger"| BE
  BE -.->|"WebSocket: tasks event"| UI
```

Routing writes through `task-queue-mcp` means mutations inherit its transition validation, `fcntl` locking, and atomic writes, so the plugin can never leave a task in a state the queue's own rules forbid. Routing reads through it means the plugin shows what the queue's owner says is there, with its TTL, dead-letter and status rules, instead of a second parser's opinion. Before v0.11.0 the plugin globbed the YAML itself and applied none of those rules. **The plugin never reads or writes queue YAML directly.**

- **UI** (`dist/index.js`) — renders the tab panel: a filterable task list and a detail view with history timeline, amendments, and context-ref previews.
- **Backend** (`dist/server.js`) — HTTP + WebSocket server launched by CloudCLI. Picks a free ephemeral port at startup and reports it to CloudCLI as JSON on stdout. The UI reaches it through CloudCLI's plugin RPC API (`api.rpc()`).

Live updates arrive over WebSocket: the backend watches the queue directory and pushes a `tasks` event when files change; the UI debounces, then re-reads through the API. A refresh makes its three reads (tasks, headless runs, dead letters) in parallel, and the backend answers the first two from one upstream `GET /tasks`. After a button press the UI refreshes once, and skips the watcher's event for the same write (since v0.12.0).

If the API truncated a read (it returns at most 1000 records per call), the header says **truncated: showing N of M** and the dead-letters badge says the count may be low. It is never hidden.

## Features

- Task list in two sections: **Open** (every non-terminal task, grouped by target agent) and **Recent** (finished tasks, newest first, in pages of 50 with Newer / Older). Recent is shown only with **Show finished** ticked; it is off by default. An agent, status or task-type filter makes it one flat list under that filter, paged the same way; the mode filter narrows the rows already shown. See [Paging](#paging)
- **Reset**, at the end of the filter bar, returns the tab to its start view: no filters, page 1, nothing selected, scrolled to the top, Show finished off. It is disabled when there is nothing to reset. See [Remembered view](#remembered-view)
- The tab **remembers its view** across switches to a chat: the open task or run, the filters, the page, the scroll position and the dead-letters section. See [Remembered view](#remembered-view)
- Detail view: full task data, history timeline, amendments, and context-ref file previews (confined to the queue and comms directories)
- **Start (headless)** launches the task's agent in the background with the dispatcher's argv, after a confirm naming the agent. **Copy start prompt** copies the same prompt to paste into a chat you are watching. See [Session launch behaviour](#session-launch-behaviour)
- Lifecycle actions, all proxied through the control API as actor `operator`. Each is recorded in the task's history with `channel: cloudcli`:
  - **Approve** a submitted or pending task
  - **Cancel** a non-terminal task — a graceful terminal record, never deleted, instead of mislabelling it `failed`
  - **Park / Unpark** — pause a task without losing sight of it. A parked task stays in the list, renders muted with an `Unpark` button, is exempt from TTL expiry, and won't be picked up until you unpark it. Unparking returns it to the status it was parked from.
  - **Amend** — append a correction to a queued task. The original description is never rewritten; amendments render below it, highlighted, so a reader can't act on stale instructions by mistake.
  - **Status change** — advance a task an agent missed (audited operator override)
  - **Requeue** — return a dead-lettered task to the queue at `submitted` (see below)
- Live connection indicator and a manual refresh button

## Dead letters

A collapsed section below the task list, showing every record in
`~/.claude/task-queue/dead-letters/` — tasks `task-dispatcher` gave up routing after
exhausting its retries. Nothing picks one up and no agent can transition it.

It exists because nothing could show them. `get_task` searched the queue root then
`archive/` and answered `not found`; this plugin globbed the queue root only. Seventeen
tasks accumulated in that directory between 2026-05-29 and 2026-07-25 — every one a
security audit request, all seventeen carrying the identical `failed_reason` — and the
only notice any of them ever got was a single Matrix message at the moment it was dropped.
A known bug quietly ate seventeen security audits over three months (vikunja#557).

Three decisions worth stating:

- **Collapsed, and a section rather than a tab.** The healthy count here is zero, so a tab
  would be permanently empty furniture. What it must never be is absent — the heading
  renders whatever the count is, including `none`, and turns red the moment it is not.
- **Grouped by failure reason.** Seventeen records with one identical reason are one bug
  that fired seventeen times. Rendering them as seventeen sibling rows reproduces exactly
  the reading that let them sit. Largest group first; newest failure first within a group.
- **The count loads on every refresh, not on expand.** A count that only appears once the
  operator opens the section is a count nobody sees.

**Requeue** sends a record back to the queue at `submitted` with its `failed_reason`
cleared and its retry count reset, via `POST /tasks/:id/requeue` on the control API — an
operator-only route in `task-queue-mcp` v0.10.0+. It is confirmed before firing, and the
confirmation says the thing that matters: requeueing does **not** fix why the task was
dropped. All seventeen of the records this shipped against would dead-letter again for the
same reason, which is vikunja#63/#169 and a separate piece of work.

## Headless runs

Below the task list, a read-only section lists agent sessions launched with no operator
watching — steward in particular runs as `agent-steward` under `claude -p`, emits one block
of final text, and exits. Every such launch already wrote its full stdout to
`~/.claude/comms/artifacts/task-launches/<agent>-<task8>.log`; before this section existed,
26 of these had accumulated with nothing able to show them, and one completed steward run
stayed invisible for four days.

Each row shows agent, short task id, status, started, duration, outcome, and the first line
of output. Click a row to open the full log.

**Status comes from the task queue, not from the log.** A log proves a session ran; it does
not prove the task closed. The two disagreeing — a finished run whose task is still
`approved` — is the feature working, not a bug. This holds for the run record too: a record
saying the run exited 0 never promotes a task's status.

### Run records

Both launchers now write `<agent>-<task8>.json` beside the log. It is a **sibling**, never a
replacement — the `.log` name is what this plugin's own reader parses and what the
launch-log retention job matches on.

The list is the **union** of the two artefacts, keyed on the shared `<agent>-<task8>` stem:

- A **log with no record** is one of the 29 runs that predate them. Times still come from
  the file's mtime, and the outcome column reads `no run record`.
- A **record with no readable log** is the security-audit launcher, which writes its output
  to `~/.pm2/logs/security-audit-<build>.log`. That prefix stays outside the preview
  allowlist deliberately — it covers every PM2 service log on this host, and adding it would
  make this endpoint a reader of all of them. The row renders anyway and the detail view
  says where the log is, because dropping it would omit the commonest kind of headless
  session here.

**The outcome column has three honest states and does not collapse them.**

| Rendered | Means |
|---|---|
| `no run record` | Predates run records; nothing is known about how it ended |
| `running` | A record with no `ended` |
| `exit 0`, `exit 3` | A real observed exit code |
| `killed by SIGKILL` | A signal killed the session |
| `ended, exit code unknown` | Nobody observed the end: the dispatcher's run wrapper was killed, CloudCLI restarted before its own child exited, or the record predates task-dispatcher 1.8.0 |
| `slot released — still running` | Past the dispatcher's max runtime; its concurrency slot was freed and the process was left alone |
| `exit 9 (after slot release)` | The same run, once its session did end |

Both launchers record a real outcome. This plugin observes its own children exit, and since
task-dispatcher 1.8.0 every dispatcher launch runs under `task_dispatcher.run_wrap`, which
waits on the session and writes `exit_code` and `reaped` (`exited` or `signal:<NAME>`) into
the record. The wrapper also adds `child_pid` and `child_pid_start_ticks`, which this plugin
parses and does not render. `ended, exit code unknown` is now the exception, and it is still
never rendered as success: that would be a counter reporting success for something nobody
observed succeed.

**Duration can be unknown**, rendered as an em dash. With a record it is `ended - started`,
and it is unknown while the run is still open — deliberately not "now minus started", which
would tick upward forever for a session that died an hour ago and has not been reaped.
Without a record it comes from the log file's timestamps, where birthtime is only trusted
when it precedes mtime: every log migrated into the shared directory on 2026-08-27 was
copied rather than moved, and a copy resets birthtime while preserving mtime.

Open runs sort above finished ones. A plain descending compare on `ended` puts them at the
bottom, under three months of finished runs.

Below the log text, a **Commands** block lists every fenced code block scraped from the
output, each with a copy button. The extraction is deliberately dumb — no inference about
which lines are "really" commands, no language-tag filtering — except that an **unterminated
fence is dropped**: a fence with no closing delimiter has no known end, and these strings are
meant to be pasted into a shell.

Both routes (`GET /headless-runs`, `GET /headless-runs/:id`) are read-only, resolve through
the same realpath path guard as the rest of the plugin, and need no new manifest permission
or env var — see [Backend API](#backend-api).

## Non-goals

- **Not a queue schema owner.** Statuses, transitions, and validation belong to `task-queue-mcp`. This plugin renders what that server permits and surfaces its rejections verbatim.
- **Not an agent runner.** It can spawn a session for a task; it does not supervise, monitor, or manage agents after launch.
- **Not a dead-letter fixer.** The Dead letters section shows what was dropped and offers
  to put it back. It does not and cannot repair the reason it was dropped — that lives in
  the dispatcher and in whatever wrote the task.
- **Not a general task tracker.** It is scoped to one queue directory of agent-coordination tasks — not a replacement for an issue tracker.

## Installation

```bash
npm install
./deploy.sh
```

`deploy.sh` builds the TypeScript, copies the plugin into CloudCLI's plugins directory (`~/.claude-code-ui/plugins/cloudcli-plugin-task-queue/`), and prints the restart command. CloudCLI manages the backend process lifecycle.

```bash
# Required after deploying — the plugin server is reloaded with the host process.
pm2 restart cloudcli
```

## Environment variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `TASK_QUEUE_API` | `http://127.0.0.1:8485` | Base URL of the task-queue-mcp HTTP API. Configurable — the default assumes the MCP server runs loopback-local to CloudCLI. Must be `https://`, or `http://` to a loopback host: the client token goes on every request, so anything else is refused. |
| `CLOUDCLI_ORIGIN` | — | Additional allowed WebSocket origin, and the origin the CloudCLI host's plugin proxy sends on its upstream leg. Both sides read the same variable so they cannot disagree. `http://localhost:3001` and `http://127.0.0.1:3001` are always allowed. |
| `AGENT_LAUNCH_POLICY` | `~/scripts/agent-launch.yml` | Path to the launch policy file (see [Session launch behaviour](#session-launch-behaviour)). |

## The client token

The plugin authenticates to task-queue-mcp with **its own client token**, read from a fixed file:

```
$HOME/.config/cloudcli-plugin-task-queue/token
```

- The file holds the plaintext token and nothing else (a trailing newline is ignored). It must be a regular file with mode `0600` or `0400`, in a directory you keep `0700`.
- task-queue-mcp holds only the token's `sha256:` digest, registered with `read,operator-write` scopes as client `cloudcli`. See task-queue-mcp's README for minting a token and its digest.
- The token is sent as `X-Task-Queue-Token`, never `Authorization`.

**Fails closed.** If the file is missing, empty, not a regular file, or has any group or other permission bit, every read and write fails. The UI shows an error naming the path and the problem, and the CloudCLI process's stderr log records it once. The token itself is never logged. A missing file is re-checked on the next request, so writing it takes effect without a restart. A token that has loaded is kept until CloudCLI restarts, so a rotated token needs a restart.

**Why a file and not an env var.** Before v0.11.0 the plugin used a shared secret granted through the manifest (`env:TASK_QUEUE_API_SECRET`). A manifest grant only works if the CloudCLI host process holds the variable, and **every Claude session CloudCLI launches inherits the host's environment**. So the credential for the queue's control API sat in every agent session. The host already passes `HOME` to every plugin, so a fixed path under it needs no manifest grant, no host variable, and no change to CloudCLI. The host never holds the token or its path.

This is containment, not a boundary: the file is readable by the user CloudCLI runs as. What it buys is that no process's environment carries the credential, the plugin's writes are attributable (`channel: cloudcli`), and its token can be revoked on its own.

### How the plugin receives its env vars

CloudCLI launches the backend as a subprocess and **strips host environment variables from it by default**. A host var reaches the plugin only when **both** are true:

1. `manifest.json` declares it — `permissions: ["env:TASK_QUEUE_API", "env:CLOUDCLI_ORIGIN"]`, and
2. the var is on CloudCLI's host-side plugin env allowlist.

Adding a new env var means updating *both* the manifest `permissions` and the host allowlist, or it is silently refused. **Do not use this path for a credential.** Anything the host holds reaches every session it launches; use a file under `$HOME`, as the token does.

## Backend API

The backend exposes a small HTTP API consumed by the UI via `api.rpc()`.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Liveness check; returns `{status, uptime, version}` |
| `GET` | `/agents` | The launch policy's agent names, `{agents: string[]}`, for the Agent filter; `[]` when the policy is unusable. Names only, read-only |
| `GET` | `/tasks` | List tasks; query params `agent`, `status` (one or comma-separated), `type`, `limit` (1-1000) and `offset` (0 or more; a bad value is a 400). Returns `{tasks, count, truncated}`, plus `offsetUnsupported: true` when the queue's API predates `offset` and the rows are page 1 |
| `GET` | `/tasks/:id` | Task detail plus context-ref previews |
| `POST` | `/tasks/:id/start` | Launch a headless session; body `{mode?: "auto"}` (`review` is refused since v0.15.0). Spawns locally, writes a run record, and records the launch in the task's history |
| `POST` | `/tasks/:id/approve` | Approve — proxied |
| `POST` | `/tasks/:id/cancel` | Cancel (terminal); body `{note?}` — proxied |
| `POST` | `/tasks/:id/status` | Operator status change; body `{status, note?, allow_override?}` — proxied |
| `POST` | `/tasks/:id/park` | Park; body `{note?}` — proxied |
| `POST` | `/tasks/:id/unpark` | Unpark; body `{note?, status?}` — proxied |
| `POST` | `/tasks/:id/amend` | Append an amendment; body `{amendment, reason?}` — proxied |
| `POST` | `/tasks/:id/requeue` | Requeue a dead-lettered task; body `{note?}` — proxied |
| `GET` | `/dead-letters` | List dead-lettered tasks; returns `{deadLetters, truncated}`. Read-only |
| `GET` | `/headless-runs` | List headless agent runs; query param `agent`. Read-only |
| `GET` | `/headless-runs/:id` | One run's full log text plus scraped commands; `:id` is `<agent>-<task8>`. Read-only |

Task, dead-letter and headless-run status reads are served from task-queue-mcp's read API. Every request to task-queue-mcp carries the plugin's `X-Task-Queue-Token`. A read the API refuses or cannot serve returns `502` with the API's error message.

**Every request and upgrade must carry a loopback `Host` at this server's own port**
(`127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`); anything else gets a `421` (or a
`403` on upgrade) before any route runs. The routes have no auth of their own, and binding
`127.0.0.1` does not stop a page in the operator's browser that rebinds its own hostname to
`127.0.0.1` (DNS rebinding). That page's requests carry its hostname in `Host`. CloudCLI's
proxy sends `127.0.0.1:<port>`. The rule is `loopbackHost` in `src/ws-guard.ts`.

WebSocket upgrade is handled on the same port. Clients receive `{type: "connected", version}` on connect and `{type: "tasks", changed}` when task files change.

**Two kinds of request are refused with a `403`**, also before any route: a `POST` that isn't
`Content-Type: application/json`, and any request whose `Origin` header is present and not on
the allowlist (an exact match). That is the whole check. A cross-site `GET` that carries no
`Origin` (a navigation, an `<img>`) is not refused; that is safe only because no `GET` route
changes anything, so a new route that changes state must be a `POST`. A page on another origin can send a text/plain or form `POST` to
`127.0.0.1:<port>` without a CORS preflight; it can't read the answer, but a Start would
already have happened. `application/json` needs a preflight this server never answers.
CloudCLI's proxy forwards the browser's `application/json` (or defaults to it) and no
`Origin`, so the tab is unaffected. The rule is `crossSiteRefusal` in `src/ws-guard.ts`.

After the `Host` check, the upgrade handler gates on the **peer address**: the server binds `127.0.0.1` on an ephemeral port, so a non-loopback peer is refused outright. An `Origin` is then checked against the allowlist **only if one is present**. A loopback peer that sends no `Origin` is accepted, because that is what CloudCLI's own plugin WS proxy looks like — the `ws` client library sends no `Origin` unless one is passed, and that leg is already authenticated by CloudCLI before the proxy is invoked. A present-but-wrong `Origin` is still refused.

> Do not "harden" this by rejecting a missing `Origin`. v0.4.0 did exactly that and 403'd every connect for three weeks, because the only client that reaches this port is the trusted proxy. The loopback bind is the boundary. The rule is a pure function in `src/ws-guard.ts` with tests for all three cases.

## Session launch behaviour

There is one Start, **Start (headless)**. It asks you to confirm, naming the agent, and then
launches the task's agent in the background:

| Agent | argv |
|-------|------|
| direct-run | `claude -p --dangerously-skip-permissions <prompt>`, task-dispatcher's argv exactly |
| run-as | `sudo -n -u <user> <launcher> --workflow-mode <mode> -- <prompt>`; the launcher sets bypass itself |

The prompt is: *You have a pending task (id=…). Read it from task-queue-mcp via get_task.
Claim it (update status to in-progress), then execute the task.* Only the id goes in, never
the task's free text.

**Permission checks are bypassed, as in every dispatcher launch.** A Start gives the session
no more reach than a dispatcher launch of the same task. What still binds it is what binds
that one: the `permissions.deny` rules in the host's managed settings, which apply in bypass
mode, and any PreToolUse hooks configured there, which block only if they are set to enforce
rather than log. Check your own host's settings before relying on either.

**Which tasks can be started is the backend's rule, not the button's.** `POST
/tasks/:id/start` launches only an `approved` task in the live queue, as the dispatcher does,
and refuses (`409`) while a session for the same task is still running: an open run record,
from a plugin or a dispatcher launch, whose `pid` or `child_pid` is alive. A recorded start
time that no longer matches means the pid was reused, so it doesn't count; this is how the
dispatcher's own `run_alive` judges the same records. It also refuses when something sits at
the task's run-record name that can't be read, and names the file: check it, and remove it if
no session for the task is running. The confirm dialog guards your own
click and nothing else. The port has no auth of its own: every local process that can reach
it is trusted as the operator, which is the same reach that process already has through the
agents' `.env` files and the queue. `npm run gate:argv` reads the dispatcher's direct-run argv from its `main` and fails
if this plugin's differs.

The session's environment matches a dispatcher launch: the agent's `.env` layered over the
CloudCLI env (`SCOPED_MCP_ALERT_*` dropped), plus `FORGE_RUN_ID`, `FORGE_TASK_ID` and
`FORGE_WORKFLOW_MODE`. The workflow mode is the task's own, with `manual-then-auto` handed on
as `auto`, the dispatcher's `child_workflow_mode()`. Pressing Start does not turn a
`semi-auto` task's children into `auto` ones. `FORGE_LAUNCH_KIND` is never passed: it means
"the dispatcher started me", and a plugin Start is your choice.

**Why review mode was removed (v0.15.0).** Neither mode could run a task. Auto used
`--permission-mode default`, under which every tool call waits for an approval a headless
`-p` session can never get (#588). Review used `--permission-mode plan`, which refuses MCP
calls, so the session's first `get_task` was refused and it exited having read nothing
(#1018). For a run-as agent, review was only ever a line in the prompt. A plugin cannot open
a CloudCLI chat, so there is no interactive Start to give instead.

**Copy start prompt** is the interactive path. It copies the same prompt to the clipboard, to
paste into a chat with the agent where you can watch it and answer it. If the browser
refuses the clipboard (an insecure context, a permission), the text appears selected in a
box instead, ready for Ctrl+C.

`mode` is validated at the parse site. An **omitted** mode is `auto`, the only one. A
**present but unrecognised** mode, `review` included, is a 400: an old client asking for
review must not get a session that runs the task.

### Paging

The list reads two queries rather than one page of up to 1,000 records:

- **Open:** `status=<every non-terminal status>`, one read. If the open set ever reaches the
  API's page ceiling, the header says `open list truncated`.
- **Recent:** `status=completed,failed,cancelled`, `limit=50`, `offset=<page × 50>`, newest
  first, with **Newer** / **Older** and "page N of M".

An agent, status or type filter replaces both with one paged query under that filter. The
mode filter has no API equivalent, so it narrows the rows already read, page by page.

**Show finished** (a checkbox at the end of the filter bar, off by default, kept in the
remembered view) decides whether finished tasks are read at all:

| List | Show finished off | Show finished on |
|---|---|---|
| Unfiltered | Open only; no Recent section, no Recent read | Open + paged Recent |
| Agent or type filter | the flat page, `status=<every non-terminal status>` | the flat page, no status parameter |
| Status filter set | the flat page under that status | the same |

An explicit status filter always wins: with `completed` selected you see completed tasks, and
the checkbox is shown disabled while a status filter is set.

A filter change, a page change, the checkbox and Reset re-read **the task list only**.
Headless runs and dead letters don't depend on the list's view, so they are re-read on the
first load, by ↻, after an action, and when the queue watcher reports a change. The watcher
skips a read only when a load of that same read already ran after the change: a list-only
read covers the list, never headless runs or dead letters (`watcherScope()` in
`src/refresh-rules.ts`). ↻ always reads everything.

`offset` needs task-queue-mcp 0.22.0. An older server refuses it as an unknown parameter;
the plugin then reads again without it and shows page 1 with the notice *Page 1 only: this
task-queue-mcp predates paging*. Headless runs still read one unfiltered page to match logs
to tasks, and dead letters are read as before.

### Remembered view

CloudCLI unmounts a plugin tab whenever you switch to a chat, which used to reset this one.
The tab now keeps its view in `sessionStorage` under `cloudcli-plugin-task-queue:view:v1`:
the selected task and run, the filters, the page, the scroll position of the list and of the
detail view, whether the dead-letters section is open, and **Show finished**. It lasts as long
as the browser tab.

**Reset** puts every one of those back to its default except two: whether the dead-letters
section is open (a preference, not a filter), and the list of agents earlier loads have seen,
which keeps the Agent dropdown full.

Only ids and settings are stored. A restored task or run is read again through the API, and
one that no longer exists returns to the list without an error. Each stored field is
validated on the way back in and dropped to its default if it fails, because any script on
the page can write that key. If storage is unavailable, the tab behaves as it did before.

### The launch policy file

A task's `target_agent` is resolved through a **data file**, not a map in the source:
`~/scripts/agent-launch.yml` by default, overridable with `AGENT_LAUNCH_POLICY`. Adapting
this plugin to a different set of agents means editing that file — no rebuild.

```yaml
my-agent:
  project_dir: ~/.claude/projects/my-agent

# An agent that must NOT run as the plugin's own user:
my-isolated-agent:
  project_dir: ~/.claude/projects/my-isolated-agent
  run_as_user: agent-my-isolated-agent
  launcher: /usr/local/sbin/forge/run-my-isolated-agent.sh
```

The file is deliberately shared with whatever else launches your agents (on the reference
deployment, a cron dispatcher reads the same file). A second copy of this roster is what
this release removes: the plugin's private map had drifted and was missing an agent
entirely, so Start refused it.

#### Two validators, one corpus

`~/scripts/agent-launch.yml` is validated independently by this plugin and by the cron
dispatcher, in two languages, with no shared code. They have already disagreed: one
resolved symlinks on the project root and the other did not, so an entry accepted here was
rejected there — and on the reference deployment that did not merely reject an entry, it
made the dispatcher fail to import on every tick.

`npm run gate:corpus` closes that. task-dispatcher owns
`tests/fixtures/launch-policy-corpus.json`, a set of accept/reject cases; this plugin
fetches it from that repo's `main` and asserts its own validator agrees on every one.

It compares **resolved values**, not just verdicts, and that is not belt-and-braces. Its
first run found a second live divergence: Node's `path.normalize` keeps a trailing
separator where Python's `os.path.normpath` strips it, so a `project_dir` written with a
trailing slash was accepted by both sides and resolved to two different strings — one of
which becomes a spawned session's working directory. No verdict ever disagreed.

#### Pre-launch credential guards

A Start of a directly-launched agent is refused, by name, if `SCOPED_MCP_BEARER_TOKEN` is
unresolved or no usable Anthropic credential is available. Without this, such a session
spawns and then fails deep inside — a 401 from every scoped-mcp tool, or a `claude -p`
that short-circuits to "Not logged in" before it reads the prompt. From the operator's
side both look like an agent that started and did nothing.

The plugin also layers `/opt/appdata/agents/<agent>/.env` into the child environment,
which the dispatcher has always done and this plugin did not. That is the substance of the
fix rather than a side effect: on the reference deployment the plugin's own process
carries no `SCOPED_MCP_BEARER_TOKEN`, so directly-launched sessions were genuinely
starting without one.

**`SCOPED_MCP_ALERT_*` is dropped from that merged environment** (v0.13.1). Every agent
`.env` carries scoped-mcp's ops-alert sink config, and a session never needs it. Passed
through, it meant any test suite a
session ran that reads those variables posted real ntfy/Matrix alerts. `scrubChildEnv()`
(`src/launch-guards.ts`) deletes every key that starts with an entry of
`CHILD_ENV_DROP_PREFIXES`, from the plugin's own environment and the agent `.env` alike,
after the merge and **before** the bearer-token check, so the environment that is checked
is the environment that is spawned. The entries are prefixes, not exact names, so a new
`SCOPED_MCP_ALERT_` variable is covered without a change here. The list is a twin of
task-dispatcher's `CHILD_ENV_DROP_PREFIXES` and the two must match; no test compares them.

The run-as branch is **not** covered: its launcher may source the agent's `.env` itself, as
the target user, so a scrub for that path belongs in the launcher, not here.

**Neither guard runs for a `run_as_user` agent, and that asymmetry is deliberate.** Such
an agent's credentials are not in this process's environment by design — they are in a
file only the target user can read, sourced by the launcher as that user, which performs
the equivalent checks itself. Running these checks on that path would fail every launch
for the one agent whose isolation is working correctly.

**`run_as_user` is the part that matters.** An entry carrying it is launched as
`sudo -n -u <user> <launcher> --workflow-mode <mode> -- <prompt>` — never as `claude`
directly. That indirection exists because such an agent's credentials are readable only by
that user; spawning `claude` as the plugin's own user instead would produce a session that
appears as the agent in every log while holding none of its credentials. If the launcher is
missing or not executable, Start fails **by name**; it does not fall back.

Every field is validated against a closed set — agent name shape, `project_dir` under
`~/.claude/projects`, `run_as_user` matching `agent-*`, `launcher` under
`/usr/local/sbin/forge/` — and the whole document is rejected on any violation. A missing or
malformed file disables Start with a named error rather than yielding an empty policy, since
an empty policy makes `run_as_user` absent for *every* agent.

A task whose `target_agent` is absent from the file returns a clean `Unknown agent` error
rather than launching.

> **Mode vocabulary.** Start sends `auto`, the only mode. A launcher taking `--workflow-mode`
> receives the task's own `semi-auto | auto | manual-then-auto`, with `manual-then-auto`
> handed on as `auto` exactly as the dispatcher hands it on; an absent or unrecognised mode
> is `semi-auto`. The reference launcher sets `--dangerously-skip-permissions` itself and
> repeats the `manual-then-auto` downgrade, which is harmless.

### Launch logs and run records

Each launch appends to `~/.claude/comms/artifacts/task-launches/<agent>-<task8>.log`, the
same shape and directory the reference dispatcher writes, so both are listable together, and
writes `<agent>-<task8>.json` beside it. The session also receives `FORGE_RUN_ID`,
`FORGE_TASK_ID` and `FORGE_WORKFLOW_MODE` in its environment; the first two make a trace
joinable back to its task.

### A Start leaves a mark on the task

Before v0.9.0 a Start made **no queue mutation at all**, so a plugin-started task stayed at
`approved` until its agent got as far as claiming it — and a session that died before that
left nothing behind anywhere. That is why one completed steward run was invisible for four
days.

A Start now appends a history entry through the control API. **The status is deliberately
unchanged**: the call re-asserts the status the task is already in. Advancing
`approved` → `in-progress` here is the obvious-looking alternative and it breaks every
plugin-started session — the agent's own first action is `update_task(in-progress)`, which
task-queue-mcp permits only *from* `approved`. Doing it for the agent means its claim is
rejected as an invalid transition.

A failure to record is logged and does not fail the Start: the session is already running by
then, and reporting the launch as failed would be the bigger lie.

## Development

```bash
npm install
npm run build   # tsc --noEmit (typecheck) + esbuild bundle to dist/
npm test        # node --test — requires Node 22.18+
npm run gate:vocabulary   # asserts the queue vocabulary matches task-queue-mcp's main
npm run gate:corpus       # asserts the launch-policy validator agrees with
                          # task-dispatcher's, over a corpus that repo owns
npm run gate:argv         # asserts a direct-run Start's argv equals the
                          # dispatcher's, read from task-dispatcher's main
```

All three gates reach the network and fail if they cannot — deliberately; a parity check
that skips offline has verified nothing. They are **separate** npm scripts and separate CI
steps because each red is a different instruction: edit `src/vocabulary.ts`, make the
launch-policy validator match, or make `buildLaunchArgv` match. Folding them together would
let one hide another, and would make "which upstream moved" a log dive.

`npm run build` is the typecheck gate — `tsc --noEmit` runs first and the bundle only happens if it passes.

The test runner executes the `.ts` files directly using Node's built-in type stripping, so **`npm test` needs Node 22.18+** even though the plugin itself runs on Node 20+ (`dist/` is bundled plain JS).

## License

MIT — see [LICENSE](LICENSE).
