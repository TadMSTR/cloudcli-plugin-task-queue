/**
 * Pre-launch credential guards, ported from task-dispatcher's launch path.
 *
 * WHY (plan agent-workflow-interop-2026-08, Phase 5.6)
 *
 * The dispatcher refuses to spawn a directly-launched agent without a resolved
 * `SCOPED_MCP_BEARER_TOKEN` and without a usable Anthropic credential, and says which one
 * is missing by name. This plugin had neither check, so a Start could spawn a session
 * doomed to fail deep inside — a 401 from every scoped-mcp tool, or a `claude -p` that
 * short-circuits to "Not logged in" and never reads the task prompt. Both look, from the
 * operator's side, like an agent that started and did nothing.
 *
 * THE PORT IS NOT JUST THE TWO CHECKS. The dispatcher layers
 * `/opt/appdata/agents/<agent>/.env` into the child environment before checking it
 * (`load_agent_env`, mirroring what `run-scoped-mcp-http.sh` sources server-side); this
 * plugin spawned with a bare `{...process.env}`. Measured on forge: the CloudCLI process
 * env carries `CLAUDE_CODE_OAUTH_TOKEN` but NO `SCOPED_MCP_BEARER_TOKEN`. So a guard that
 * checked only `process.env` would have refused every non-run-as Start — correctly, in the
 * sense that those sessions really were starting without scoped-mcp tools, but that is the
 * bug rather than the fix. Layering the agent's own env is what makes the guard a guard
 * instead of a blanket refusal, and it is what the dispatcher has always done.
 *
 * THE RUN-AS ASYMMETRY IS DELIBERATE — DO NOT "FIX" IT
 *
 * Neither check runs for an agent with `runAsUser` set, exactly as in the dispatcher. For
 * such an agent the credentials are not in this process's environment BY DESIGN: they live
 * in a file owned by and readable only by the target user, and the launcher sources them as
 * that user. Running these checks on that path would fail every launch for the one agent
 * whose isolation is working correctly.
 *
 * The launcher performs the equivalent fail-loud checks itself, by name and as the right
 * user (`: "${VAR:?}"` on SCOPED_MCP_BEARER_TOKEN, TASK_QUEUE_TOKEN, GITHOST_MCP_AUTH_TOKEN,
 * CLAUDE_CODE_OAUTH_TOKEN). What it cannot cover is the launcher itself being absent, and
 * the caller already checks that separately.
 */

import fs from 'node:fs';
import { isTerminal } from './vocabulary.ts';
import type { RunRecordState } from './run-record.ts';
import path from 'node:path';

/**
 * Name prefixes no direct (non-run-as) Start may carry, whether from the parent env or the
 * agent's `.env`. The run-as path is not covered: sudo resets the parent env, but the run-as
 * wrapper may source the agent's own `.env` itself, so a scrub for it belongs in that wrapper. `SCOPED_MCP_ALERT_*` is the ops-alert sink config of the scoped-mcp PM2 servers,
 * which source the `.env` themselves; a session reaches them over HTTP and never needs it.
 * In a session it only lets a test suite post real ntfy/Matrix alerts (vikunja#1685). A
 * prefix, not names: a new sink must not leak by default.
 *
 * TWIN: task-dispatcher's `CHILD_ENV_DROP_PREFIXES` (`src/task_dispatcher/cli.py`). The two
 * must match; no gate compares them (`launch-policy-corpus` covers launch-policy validation
 * only).
 */
export const CHILD_ENV_DROP_PREFIXES: readonly string[] = ['SCOPED_MCP_ALERT_'];

/** Delete every key starting with a `CHILD_ENV_DROP_PREFIXES` entry, in place; return env. */
export function scrubChildEnv<T extends Record<string, string | undefined>>(env: T): T {
  for (const key of Object.keys(env)) {
    if (CHILD_ENV_DROP_PREFIXES.some((prefix) => key.startsWith(prefix))) delete env[key];
  }
  return env;
}

/**
 * The env a Start spawns with: a COPY of the checked env plus the run identity and the
 * workflow mode, the three variables the dispatcher sets for a direct launch.
 *
 * A copy, because for a run-as agent `checked` is `process.env` itself (see
 * preLaunchEnv), and deleting from it would change the plugin's own environment.
 *
 * `FORGE_LAUNCH_KIND` is removed, as the dispatcher pops it. A session reads it as "the
 * dispatcher started me unattended for this task" and acts without Ted on that basis
 * (shared-build-review Step 0). A plugin Start is Ted's choice, so a value inherited from
 * the CloudCLI process env must never reach the session.
 */
export function startEnv(
  checked: NodeJS.ProcessEnv,
  ids: { workflowMode: string; runId: string; taskId: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...checked,
    FORGE_WORKFLOW_MODE: ids.workflowMode,
    FORGE_RUN_ID: ids.runId,
    FORGE_TASK_ID: ids.taskId,
  };
  delete env.FORGE_LAUNCH_KIND;
  return env;
}

/** Where each agent's server-side environment file lives. */
const AGENT_ENV_ROOT = '/opt/appdata/agents';

/**
 * The same shape the roster's agent names are validated against. Re-checked here rather
 * than trusted, because this value becomes a path segment: callers reach this function
 * with a name that came out of a queue YAML, and a validated-elsewhere invariant is one
 * refactor away from not holding.
 */
const AGENT_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/**
 * Parse a KEY=VALUE file. A missing or unreadable file is an empty object, not an error —
 * an agent may legitimately have none, and the caller's check is on the RESULT.
 *
 * Mirrors task-dispatcher's `read_env_file` deliberately, including its documented
 * deviations from `source`: no `$VAR` expansion, no `export ` prefix, no line
 * continuations. These files are written by this fleet and every one is flat KEY=VALUE.
 * The quote handling repeats Python's `.strip().strip('"').strip("'")` in the same order,
 * because "one layer of quoting" and "all leading/trailing quote characters" differ on
 * inputs like `""x""` and the two sides must agree on which they implement.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const eq = line.indexOf('=');
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    let value = line.slice(eq + 1).trim();
    value = value.replace(/^"+/, '').replace(/"+$/, '');
    value = value.replace(/^'+/, '').replace(/'+$/, '');
    env[key] = value;
  }
  return env;
}

/**
 * Read `/opt/appdata/agents/<agent>/.env`, or `{}` if it is absent or unreadable.
 *
 * `envRoot` is injectable so tests need not own a path under /opt.
 */
export function loadAgentEnv(agent: string, envRoot: string = AGENT_ENV_ROOT): Record<string, string> {
  if (!AGENT_NAME_RE.test(agent)) return {};
  try {
    return parseEnvFile(fs.readFileSync(path.join(envRoot, agent, '.env'), 'utf-8'));
  } catch {
    return {};
  }
}

/**
 * Whether a headless `claude -p` launched with this environment can authenticate.
 *
 * Ported from the dispatcher's `anthropic_creds_usable` (SMCP-29/SMCP-32). Any one of the
 * three token variables is sufficient — they short-circuit the same way — and the OAuth
 * file is the last resort.
 *
 * `expiresAt > now` is a correct usability test here rather than an over-strict one:
 * headless mode does NOT interactively refresh an expired OAuth token, it prints the login
 * prompt instead. So an expired token is genuinely unusable, not merely stale.
 */
export function anthropicCredsUsable(
  env: Record<string, string | undefined>,
  oauthPath: string,
  now: number = Date.now(),
): boolean {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  try {
    const oauth = (JSON.parse(fs.readFileSync(oauthPath, 'utf-8')) as {
      claudeAiOauth?: { accessToken?: string; expiresAt?: number };
    }).claudeAiOauth;
    if (!oauth?.accessToken) return false;
    return (oauth.expiresAt ?? 0) > now;
  } catch {
    return false;
  }
}

export interface GuardOk {
  ok: true;
  /** The environment the child should be spawned with. */
  env: Record<string, string | undefined>;
}
export interface GuardFail {
  ok: false;
  error: string;
}

export interface GuardOptions {
  /** Injectable for tests; defaults to the real locations. */
  envRoot?: string;
  oauthPath: string;
  now?: number;
}

/**
 * Build the child environment and refuse the launch if it cannot possibly authenticate.
 *
 * Returns the environment to spawn with on success — the caller must use it rather than
 * rebuilding one, or the thing that was checked and the thing that is used come apart,
 * which is how a guard becomes decoration.
 *
 * `runAsUser` short-circuits BOTH checks and returns the parent environment untouched. See
 * the module header: that asymmetry is the correct behaviour, not an oversight.
 */
export function preLaunchEnv(
  agent: string,
  runAsUser: string | null,
  parentEnv: Record<string, string | undefined>,
  opts: GuardOptions,
): GuardOk | GuardFail {
  if (runAsUser) {
    // sudo scrubs the environment anyway, and the launcher sources the agent's
    // credentials as the target user. Checking this process's env would be asking the
    // wrong question of the wrong user.
    return { ok: true, env: parentEnv };
  }

  // Scrubbed before any check reads it, so the env that was checked is the env that is used.
  const env = scrubChildEnv({ ...parentEnv, ...loadAgentEnv(agent, opts.envRoot) });

  if (!env.SCOPED_MCP_BEARER_TOKEN) {
    return {
      ok: false,
      error:
        `SCOPED_MCP_BEARER_TOKEN unresolved for agent '${agent}' — refusing to launch. `
        + `.mcp.json interpolates bare $VAR only, with no :?/:- operators, so an unresolved `
        + `token fails as a 401 deep inside the session instead of here.`,
    };
  }

  if (!anthropicCredsUsable(env, opts.oauthPath, opts.now)) {
    return {
      ok: false,
      error:
        `No usable Anthropic credential (OAuth expired, or no ANTHROPIC_API_KEY / `
        + `ANTHROPIC_AUTH_TOKEN / CLAUDE_CODE_OAUTH_TOKEN) — refusing to launch '${agent}'. `
        + `Run \`claude /login\` to restore headless launches.`,
    };
  }

  return { ok: true, env };
}

/**
 * Why a Start must not launch a session for this task, or null if it may.
 *
 * The task lookup goes through task-queue-mcp's `GET /tasks/{id}`, which also resolves
 * archived and dead-lettered records. Before v0.11.0 the plugin scanned only the live
 * queue directory, so Start could never reach them. Viewing them is useful; launching an
 * agent at one is not. A dead letter's route is to Requeue, and a finished task has
 * nothing left to do. The agent would be refused when it tried to claim, but by then a
 * session has already been spawned.
 */
export function launchRefusal(task: { queue_location?: unknown; status?: unknown }): string | null {
  const location = typeof task.queue_location === 'string' ? task.queue_location : 'queue';
  if (location !== 'queue') return `task is in ${location}, not the live queue`;
  const status = typeof task.status === 'string' ? task.status : '';
  if (isTerminal(status)) return `task is ${status}`;
  // Only `approved`: the dispatcher launches nothing else, and the UI shows Start for nothing
  // else. Before this the route launched `submitted`, `parked` and `in-progress` tasks too,
  // so any local process could start a bypass session on work nobody had approved
  // (audit F-02, task-queue-plugin-qol-2026-12). A Start leaves the task `approved` on
  // purpose (see recordStartInQueue), so this alone does not stop a second Start:
  // liveRunRefusal does.
  if (status !== 'approved') return `task is ${status || 'of unknown status'}, not approved`;
  return null;
}

/**
 * Why a Start must not launch, given the run record already on disk for this agent and task,
 * or null if it may.
 *
 * A Start leaves its task at `approved`, so the button is still there after a launch, and a
 * dispatcher launch is `approved` too until its session claims the task. Since v0.15.0 a
 * direct-run Start really runs, so a second click started a second unattended session on the
 * same task in the same project directory (audit F-01). The record the first launch wrote
 * (plugin or dispatcher; both use the same file name) is the evidence: still open, with a
 * process that is alive, means a session for this task is running now.
 *
 * Alive is judged as task-dispatcher's `run_alive` judges the same records (audit R2-01): the
 * run's `pid` OR its `child_pid`, each against its recorded start ticks when there are any. A
 * dispatcher record's `pid` is the run wrapper's, and the session outlives a wrapper killed by
 * SIGKILL or OOM, so `pid` alone let a Start through while the dispatcher still counted the
 * run. TWIN of task_dispatcher.cli.run_alive (task-dispatcher origin/main 3231e51); no gate
 * pins the two yet, #1888 (id 1971) lists it with the other twins.
 *
 * `alive` is injected so this stays a pure function. A dead process, no pid or an ended run
 * do not refuse: the reaper may not have closed the record yet, and a record that only says
 * "once started" is not a running session.
 */
export function liveRunRefusal(
  taskId: string,
  record: {
    task_id: string;
    ended: string | null;
    pid: number | null;
    pid_start_ticks?: number | null;
    child_pid?: number | null;
    child_pid_start_ticks?: number | null;
    launched_by?: string;
  } | null,
  alive: (pid: number | null | undefined, startTicks: number | null | undefined) => boolean,
): string | null {
  if (!record || record.ended !== null) return null;
  // The file name carries only the id's first 8 characters; another task sharing them is
  // not this task's session. (A live record of that other task is R2-02, deferred.)
  if (record.task_id !== taskId) return null;
  let livePid: number | null = null;
  if (alive(record.pid, record.pid_start_ticks)) livePid = record.pid;
  else if (alive(record.child_pid, record.child_pid_start_ticks)) livePid = record.child_pid ?? null;
  if (livePid === null) return null;
  return `a session for this task is already running (pid ${livePid}, `
    + `started by ${record.launched_by ?? 'unknown'})`;
}

/**
 * The Start route's whole decision, or null to launch: the task's own state first
 * (launchRefusal), then what sits at its run-record name. Pure, so the route is one call that
 * a test can pin and every branch here is tested (audit R2-03: the route's inline version
 * passed its wiring tests with the live-run result discarded).
 *
 * An unreadable record FAILS CLOSED (audit R2-01): something is at this task's run-record
 * name and nothing can say whether its session is running. Both writers rename into place,
 * so it is rare, and the operator can look at the file and remove it. Failing open would also
 * let the launch overwrite it unread.
 */
export function startRefusal(
  taskId: string,
  task: { queue_location?: unknown; status?: unknown },
  onDisk: RunRecordState,
  alive: (pid: number | null | undefined, startTicks: number | null | undefined) => boolean,
): string | null {
  const taskRefusal = launchRefusal(task);
  if (taskRefusal) return taskRefusal;
  if (onDisk.kind === 'unreadable') {
    return `its run record exists but can't be read (${onDisk.reason}); `
      + `check ${onDisk.path} and remove it if no session for this task is running`;
  }
  return liveRunRefusal(taskId, onDisk.kind === 'record' ? onDisk.loaded.record : null, alive);
}

/**
 * Field 22 of `/proc/<pid>/stat`, the process's start time in clock ticks since boot, or
 * null when there is no such process (or the file can't be parsed). TWIN of
 * task_dispatcher.run_wrap.pid_start_ticks. Field 2 (comm) is parenthesised and may hold
 * spaces and ')', so the fields are split after the LAST ')'.
 */
export function pidStartTicks(pid: number, readStat: (p: string) => string = (p) => fs.readFileSync(p, 'latin1')): number | null {
  let data: string;
  try {
    data = readStat(`/proc/${pid}/stat`);
  } catch {
    return null;
  }
  const close = data.lastIndexOf(')');
  if (close < 0) return null;
  const rest = data.slice(close + 1).trim().split(/\s+/);
  const field = rest[19];   // field 22 overall; the slice drops fields 1 and 2
  if (field === undefined || !/^[0-9]+$/.test(field)) return null;
  return Number(field);
}

/**
 * Whether `pid` names a live process that is still the one launched: TWIN of
 * task_dispatcher.cli.pid_alive. Read from /proc, not `kill(pid, 0)`: /proc/<pid>/stat is
 * world-readable, so a run-as launch's root-owned sudo pid reads as alive without the EPERM
 * special case. With recorded start ticks, a different start time is a reused pid and reads
 * as dead; with none (plugin records, older ones), presence decides.
 */
export function pidAlive(
  pid: number | null | undefined,
  startTicks: number | null | undefined = null,
  readStat?: (p: string) => string,
): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  const current = pidStartTicks(pid, readStat);
  if (current === null) return false;
  if (typeof startTicks === 'number' && Number.isInteger(startTicks)) return current === startTicks;
  return true;
}
