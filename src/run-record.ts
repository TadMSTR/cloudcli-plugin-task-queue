/**
 * Run records — the entity that turns a launch from a side effect into a fact.
 *
 * Written by BOTH launchers into ~/.claude/comms/artifacts/task-launches/ as
 * `<agent>-<task8>.json`, a SIBLING of the `<agent>-<task8>.log` each already wrote.
 * The log's name is deliberately untouched: this plugin's own reader parses it, and the
 * launch-log retention job matches on it, so renaming it to make room for a record would
 * have silently stopped both.
 *
 * This module is both the writer (for runs this plugin starts) and the parser. It has no
 * `fs` import beyond what the writer needs and no HTTP, so it is unit-testable without
 * booting server.ts — the ws-guard.ts reason.
 *
 * THE FIELD SET IS A CROSS-REPO CONTRACT with task_dispatcher.cli.write_run_record() and,
 * since task-dispatcher 1.8.0, task_dispatcher.run_wrap, which adds `child_pid`,
 * `child_pid_start_ticks` and the real outcome. There is no gate pinning the two yet;
 * Phase 5 of agent-workflow-interop-2026-08 is where that lands. Until then,
 * parseRunRecord() below treats every field except `task_id` as optional, so a dispatcher
 * that adds one does not make this side refuse the record outright.
 */

import fs from 'node:fs';
import path from 'node:path';
import { resolveAllowedPath } from './path-guard.ts';
import { runRecordFileName } from './launch-policy.ts';

/** What a launcher writes. Nulls are meaningful: see `exit_code`. */
export interface RunRecord {
  run_id: string;
  task_id: string;
  agent: string;
  /**
   * 'dispatcher' | 'dispatcher-audit' | 'dispatcher-fixer' | 'dispatcher-fixcheck' |
   * 'dispatcher-return' | 'dispatcher-crossagent' | 'plugin' — who started it. A free
   * string, rendered raw ("via <value>"): this list is documentation, and a value missing
   * from it still parses and shows (#1737).
   */
  launched_by: string;
  run_as_user: string | null;
  launcher: string | null;
  workflow_mode: string;
  started: string;
  /** For a dispatcher run since task-dispatcher 1.8.0, the pid of its run wrapper. */
  pid: number | null;
  /**
   * Field 22 of `/proc/<pid>/stat` when `pid` was recorded (dispatcher records). Lets a
   * liveness check tell the launched process from a later one that reused its pid. Null for
   * plugin Starts and older records, which are then judged on presence alone.
   */
  pid_start_ticks?: number | null;
  /**
   * The session's own pid, under the dispatcher's run wrapper (task-dispatcher 1.8.0).
   * Parsed so the record round-trips; nothing here renders it. Null for plugin Starts and
   * for older records.
   */
  child_pid?: number | null;
  child_pid_start_ticks?: number | null;
  /** ISO timestamp, or null while the run is still open. */
  ended: string | null;
  /**
   * The observed exit code, or null. NULL IS NOT A MISSING VALUE AND NEVER MEANS ZERO.
   *
   * Both producers observe their sessions exit: this plugin from its long-lived process,
   * and the dispatcher (since 1.8.0) through task_dispatcher.run_wrap, which waits on the
   * session it launches. So a real code is the normal case for both. It is null when a
   * signal killed the session (`reaped` names it), when the watcher itself was gone
   * (`pid-gone`: the wrapper was killed, or CloudCLI restarted), and for dispatcher records
   * written before 1.8.0. A zero here would report success for something nobody observed
   * succeed.
   */
  exit_code: number | null;
  /**
   * Who closed the record and how: 'exited' | 'signal:<NAME>' (the session's own end),
   * 'pid-gone' (no watcher saw it end) or 'max-runtime' (the dispatcher released the slot
   * while the session kept running). Null while open.
   */
  reaped: string | null;
  /**
   * Set only on a 'max-runtime' record whose session later ended: when it ended, and how
   * ('exited' | 'signal:<NAME>'). `ended` and `reaped` keep the slot release.
   */
  exited?: string | null;
  outcome?: string | null;
  log_path: string;
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

/** A pid: a positive integer, else null. 0 or a non-number is not a pid. */
function posInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
}

/** A recorded start time: any integer, as the dispatcher writes it; anything else is null. */
function ticks(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) ? v : null;
}

/**
 * Parse a record written by either launcher. Returns null for anything unusable.
 *
 * Tolerant on purpose, and only in one direction: an UNKNOWN field is ignored and a
 * MISSING field degrades to null, but a record with no `task_id` is rejected outright
 * because every consumer here joins on it. The two writers live in different repositories
 * and deploy separately, so a record from a newer dispatcher than this plugin is a
 * routine state, not a corruption — refusing it would blank the panel on exactly the
 * runs the operator most wants to see.
 */
export function parseRunRecord(raw: unknown): RunRecord | null {
  // Array.isArray is intent, not validation: JSON cannot put a `task_id` property on an
  // array, so the check below already rejects every array. Stated explicitly so the shape
  // this accepts is readable, rather than inferred from what happens to fail later.
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const taskId = str(r.task_id);
  if (!taskId) return null;
  return {
    run_id: str(r.run_id),
    task_id: taskId,
    agent: str(r.agent),
    launched_by: str(r.launched_by, 'unknown'),
    run_as_user: strOrNull(r.run_as_user),
    launcher: strOrNull(r.launcher),
    workflow_mode: str(r.workflow_mode, 'unknown'),
    started: str(r.started),
    // A pid of 0 or a non-number is not a pid. Left null rather than coerced, so
    // "no pid recorded" and "pid 0" cannot be confused.
    pid: posInt(r.pid),
    pid_start_ticks: ticks(r.pid_start_ticks),
    child_pid: posInt(r.child_pid),
    child_pid_start_ticks: ticks(r.child_pid_start_ticks),
    ended: strOrNull(r.ended),
    exit_code: typeof r.exit_code === 'number' ? r.exit_code : null,
    reaped: strOrNull(r.reaped),
    exited: strOrNull(r.exited),
    outcome: strOrNull(r.outcome),
    log_path: str(r.log_path),
  };
}

/** A record and the realpath-resolved path it was read from. */
export interface LoadedRunRecord {
  path: string;
  record: RunRecord;
}

/**
 * Read a run record through the path guard. THE only way this plugin reads one.
 *
 * Extracted here rather than left in server.ts because server.ts calls `listen()` at
 * import time and cannot be unit-tested — which is exactly how one of its two readers
 * came to be missing this guard in the first place. That reader's content is not
 * surfaced anywhere, so nothing failed and nothing was red; it was found by a pre-audit
 * sweep and its fix then had no regression test of its own. Both readers now call this,
 * and this has tests.
 *
 * Returns the resolved path alongside the record so a caller that writes the record back
 * uses the path the guard approved, rather than re-deriving one that was never checked.
 */
export function loadRunRecord(
  dir: string,
  agent: string,
  taskId: string,
  allowedPrefixes: string[],
): LoadedRunRecord | null {
  const resolved = resolveAllowedPath(
    path.join(dir, runRecordFileName(agent, taskId)),
    allowedPrefixes,
  );
  if (!resolved) return null;
  let record: RunRecord | null;
  try {
    record = parseRunRecord(JSON.parse(fs.readFileSync(resolved, 'utf-8')));
  } catch {
    return null;   // absent or corrupt: the caller falls back to the mtime derivation
  }
  return record ? { path: resolved, record } : null;
}

/**
 * What is on disk under a task's run-record name, for the Start route's live-run check.
 *
 * loadRunRecord folds "no file" and "a file it could not read" into one null, which is
 * right for display (the list falls back to the log's mtime) and wrong for a guard: the
 * Start route used to treat both as "no run" (audit R2-01, task-queue-plugin-qol-2026-12).
 * This keeps them apart:
 *   - `absent`: nothing at the name. Nothing is running under it.
 *   - `unreadable`: something is at the name, but it is not a record this plugin can read
 *     (unparseable, no `task_id`, or refused by the path guard: a link out of the launch
 *     directory, say). Both writers rename into place, so this is rare, and the caller
 *     fails closed on it (see server.ts).
 *   - `record`: read through the same guard as loadRunRecord.
 */
/** A run record is a few hundred bytes; anything past this is not one. */
export const RUN_RECORD_MAX_BYTES = 64 * 1024;

export type RunRecordState =
  | { kind: 'absent' }
  | { kind: 'unreadable'; path: string; reason: string }
  | { kind: 'record'; loaded: LoadedRunRecord };

export function runRecordState(
  dir: string,
  agent: string,
  taskId: string,
  allowedPrefixes: string[],
): RunRecordState {
  const named = path.join(dir, runRecordFileName(agent, taskId));
  try {
    fs.lstatSync(named);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'unreadable', path: named, reason: `stat failed: ${code ?? 'unknown error'}` };
  }
  const resolved = resolveAllowedPath(named, allowedPrefixes);
  if (!resolved) return { kind: 'unreadable', path: named, reason: 'refused by the path guard' };
  // The Start route runs this on the server's only thread, so a FIFO here would hang every
  // request and a device node would run its driver's open (FW-27). lstat first and refuse
  // anything but a regular file of a sane size, open without following or blocking, and
  // check the open fd is the file that was lstat'ed. Read at most the cap plus one byte.
  let text: string;
  try {
    const pre = fs.lstatSync(resolved);
    if (!pre.isFile()) return { kind: 'unreadable', path: named, reason: 'not a regular file' };
    if (pre.size > RUN_RECORD_MAX_BYTES) return { kind: 'unreadable', path: named, reason: 'larger than a run record' };
    const fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.dev !== pre.dev || st.ino !== pre.ino) {
        return { kind: 'unreadable', path: named, reason: 'changed while being opened' };
      }
      const buf = Buffer.alloc(RUN_RECORD_MAX_BYTES + 1);
      let got = 0;
      for (let n; got < buf.length && (n = fs.readSync(fd, buf, got, buf.length - got, null)) > 0;) got += n;
      if (got > RUN_RECORD_MAX_BYTES) return { kind: 'unreadable', path: named, reason: 'larger than a run record' };
      text = buf.subarray(0, got).toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { kind: 'unreadable', path: named, reason: `read failed: ${(err as NodeJS.ErrnoException).code ?? 'unknown error'}` };
  }
  let record: RunRecord | null;
  try {
    record = parseRunRecord(JSON.parse(text));
  } catch {
    // A fixed reason, not the error's message: JSON.parse quotes the file's text in it, and
    // the reason goes into the HTTP answer and the log.
    return { kind: 'unreadable', path: named, reason: 'could not be read as a JSON file' };
  }
  if (!record) return { kind: 'unreadable', path: named, reason: 'not a run record' };
  return { kind: 'record', loaded: { path: resolved, record } };
}

export interface RunSpan {
  started: string;
  ended: string;
  /** null when unknowable OR when the run has not ended. Never rendered as zero. */
  duration_s: number | null;
}

/**
 * The run's span, from the record rather than from file timestamps.
 *
 * `ended: null` means the run is still open, and duration is therefore not yet a
 * quantity — not zero, and not "now minus started", which would tick upward on every
 * poll for a session that in fact died an hour ago and has not been reaped. The list
 * shows the started time for those, and the reaper fills the rest in.
 *
 * Returns null if the record carries no usable start time, so the caller can fall back
 * to the mtime derivation the 29 pre-record logs still depend on.
 */
export function recordSpan(record: RunRecord): RunSpan | null {
  const startMs = Date.parse(record.started);
  if (!Number.isFinite(startMs)) return null;
  const endMs = record.ended === null ? NaN : Date.parse(record.ended);
  if (!Number.isFinite(endMs)) {
    return { started: new Date(startMs).toISOString(), ended: '', duration_s: null };
  }
  return {
    started: new Date(startMs).toISOString(),
    ended: new Date(endMs).toISOString(),
    // A negative span means the two timestamps disagree about ordering; report unknown
    // rather than a negative duration. The same failure the mtime path already guards.
    duration_s: endMs >= startMs ? Math.round((endMs - startMs) / 1000) : null,
  };
}

/**
 * How a finished run ended, in one phrase, or null while it is still open.
 *
 *   'exit 0', 'exit 3'                     an observed exit code
 *   'killed by SIGKILL'                    a signal killed the session (either producer)
 *   'ended, exit code unknown'             nobody observed the end: the dispatcher's run
 *                                          wrapper was killed, CloudCLI restarted before
 *                                          its child exited, or the record predates
 *                                          task-dispatcher 1.8.0
 *   'slot released — still running'        past the dispatcher's max runtime; the slot was
 *                                          freed and the session left alone
 *   'exit 9 (after slot release)'          the same run, once its session did end
 *
 * "ended, exit code unknown" is no longer the normal case for a dispatcher run: since
 * 1.8.0 its wrapper records a real code. It is still never collapsed into success.
 */
export function outcomeLabel(record: RunRecord): string | null {
  if (record.ended === null) return null;
  if (record.reaped === 'max-runtime') {
    if (!record.exited) return 'slot released — still running';
    const later = endLabel(record.exit_code, record.outcome ?? null);
    return `${later} (after slot release)`;
  }
  return endLabel(record.exit_code, record.reaped);
}

const SIGNAL_REAPED = /^signal:([A-Z0-9+]{1,16})$/;

function endLabel(exitCode: number | null, how: string | null): string {
  if (exitCode !== null) return `exit ${exitCode}`;
  const sig = how === null ? null : SIGNAL_REAPED.exec(how);
  if (sig) return `killed by ${sig[1]}`;
  return 'ended, exit code unknown';
}

// ── Assembling a list row ─────────────────────────────────────────────
//
// Extracted from server.ts's listHeadlessRuns for the reason every other module here was
// (ws-guard, path-guard, control-api, dead-letters): server.ts opens a listener at import
// time, so nothing that lives in it can be unit-tested. This is the part with the actual
// decisions in it — which source wins on times, what a missing record means, and what
// gets said when nothing is known — so it is the part that must be testable.

/** What the caller gathered from disk for one `<agent>-<task8>` stem. */
export interface RunSources {
  agent: string;
  taskId8: string;
  /** The parsed run record, or null for the runs that predate them. */
  record: RunRecord | null;
  /** Times derived from the log's mtime/birthtime, or null when no log is readable. */
  fileTimes: RunSpan | null;
  logSize: number;
  firstLine: string;
  /** The live queue task matching the id prefix, if exactly one does. */
  queue?: { status: string; taskId: string };
}

export interface HeadlessRunView {
  id: string;
  agent: string;
  task_id8: string;
  task_id: string | null;
  status: string;
  started: string;
  ended: string;
  duration_s: number | null;
  size: number;
  first_line: string;
  has_record: boolean;
  launched_by: string | null;
  outcome: string | null;
  exit_code: number | null;
  log_readable: boolean;
}

export function toHeadlessRunView(src: RunSources): HeadlessRunView {
  const { record } = src;
  // The record wins on times when it has usable ones: it knows when the PROCESS started,
  // where the log only knows when its file was touched. For the 26 logs copy-migrated on
  // 2026-08-27 those differ by months, which is why runTimes() has to distrust birthtime
  // at all — a record has no such problem and does not need the same defence.
  const times = (record ? recordSpan(record) : null)
    ?? src.fileTimes
    ?? { started: '', ended: '', duration_s: null };
  return {
    id: `${src.agent}-${src.taskId8}`,
    agent: src.agent,
    task_id8: src.taskId8,
    // The record carries the WHOLE task id even when no live queue task matches the
    // prefix — which is what keeps an archived task's run identifiable.
    task_id: src.queue?.taskId ?? record?.task_id ?? null,
    // Status comes from the QUEUE and only from the queue. A run record proves a session
    // ran and how it ended; it does not prove the task closed. steward-f42d3aeb is a
    // completed run whose task sat at `approved` for four days — that disagreement is
    // signal, and inferring status from the record would erase it.
    status: src.queue?.status ?? 'unknown',
    size: src.logSize,
    first_line: src.firstLine,
    has_record: record !== null,
    launched_by: record?.launched_by ?? null,
    outcome: record ? outcomeLabel(record) : null,
    exit_code: record?.exit_code ?? null,
    log_readable: src.fileTimes !== null,
    ...times,
  };
}

/**
 * List order: open runs first, then most recently ended.
 *
 * Open runs have no `ended`, which a plain descending string compare sorts to the BOTTOM
 * — underneath three months of finished ones, which is precisely where an operator will
 * not look for the session that is running right now.
 */
export function compareRuns(a: HeadlessRunView, b: HeadlessRunView): number {
  if (!a.ended !== !b.ended) return a.ended ? 1 : -1;
  return a.ended ? b.ended.localeCompare(a.ended) : b.started.localeCompare(a.started);
}
