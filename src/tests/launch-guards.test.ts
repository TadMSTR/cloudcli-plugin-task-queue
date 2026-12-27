import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseEnvFile,
  loadAgentEnv,
  anthropicCredsUsable,
  preLaunchEnv,
  scrubChildEnv,
  startEnv,
} from '../launch-guards.ts';

/**
 * The property under test is not "these functions parse files". It is that a Start which
 * cannot authenticate is refused HERE, by name, instead of becoming a session that 401s
 * deep inside — and that the one agent whose isolation works correctly is not refused
 * along with it.
 */

function tmpdir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'launch-guards-'));
}

function withAgentEnv(agent: string, contents: string): string {
  const root = tmpdir();
  fs.mkdirSync(path.join(root, agent), { recursive: true });
  fs.writeFileSync(path.join(root, agent, '.env'), contents);
  return root;
}

function oauthFile(body: unknown): string {
  const f = path.join(tmpdir(), '.credentials.json');
  fs.writeFileSync(f, JSON.stringify(body));
  return f;
}

const FUTURE = Date.now() + 3_600_000;
const PAST = Date.now() - 3_600_000;

// ── parseEnvFile ─────────────────────────────────────────────────────────────

test('parses flat KEY=VALUE lines', () => {
  const env = parseEnvFile('A=1\nB=two\n');
  assert.equal(env.A, '1');
  assert.equal(env.B, 'two');
});

test('skips comments, blank lines, and lines with no =', () => {
  const env = parseEnvFile('# comment\n\nnot-an-assignment\nA=1\n');
  assert.deepEqual(Object.keys(env), ['A']);
});

test('a value containing = keeps everything after the first one', () => {
  // Base64 and JWT-shaped secrets end in `=` padding; splitting on every `=` would
  // truncate exactly the values this guard exists to check.
  assert.equal(parseEnvFile('TOKEN=abc=def==\n').TOKEN, 'abc=def==');
});

test('surrounding quotes are stripped', () => {
  assert.equal(parseEnvFile('A="quoted"\n').A, 'quoted');
  assert.equal(parseEnvFile("A='quoted'\n").A, 'quoted');
});

test('$VAR is NOT expanded', () => {
  // Deliberate deviation from `source` semantics, matching the dispatcher's parser. A
  // side that expanded would resolve a token the other side left literal.
  assert.equal(parseEnvFile('A=$HOME\n').A, '$HOME');
});

// ── loadAgentEnv ─────────────────────────────────────────────────────────────

test('reads the agent env file', () => {
  const root = withAgentEnv('developer', 'SCOPED_MCP_BEARER_TOKEN=tok\n');
  assert.equal(loadAgentEnv('developer', root).SCOPED_MCP_BEARER_TOKEN, 'tok');
});

test('a missing env file is empty, not an error', () => {
  assert.deepEqual(loadAgentEnv('nobody', tmpdir()), {});
});

test('an agent name outside the roster shape reads nothing', () => {
  // The name becomes a path segment and reaches here from a queue YAML. Traversal is
  // refused rather than sanitised: there is no legitimate agent named `../../etc`.
  //
  // THE TARGET FILE IS PLANTED ON PURPOSE. An earlier version of this test pointed the
  // traversal at a path that did not exist, so `readFileSync` threw and the function
  // returned {} whether or not the name check ran — it asserted the right outcome for
  // the wrong reason, and deleting the guard left it green. Removing AGENT_NAME_RE must
  // now change the RESULT, not just the route to it.
  const base = tmpdir();
  const root = path.join(base, 'agents');
  fs.mkdirSync(path.join(root, 'developer'), { recursive: true });
  fs.writeFileSync(path.join(root, 'developer', '.env'), 'SCOPED_MCP_BEARER_TOKEN=tok\n');

  // `<root>/../reachable/.env` exists, so an unguarded join would read it.
  fs.mkdirSync(path.join(base, 'reachable'), { recursive: true });
  fs.writeFileSync(path.join(base, 'reachable', '.env'), 'SCOPED_MCP_BEARER_TOKEN=stolen\n');

  assert.deepEqual(loadAgentEnv('../reachable', root), {});
  assert.deepEqual(loadAgentEnv('/etc/shadow', root), {});
  assert.deepEqual(loadAgentEnv('Developer', root), {});
  // The sanity half: a name that IS in shape still reads its file, so the assertions
  // above are about the name check rather than about the fixture being unreadable.
  assert.equal(loadAgentEnv('developer', root).SCOPED_MCP_BEARER_TOKEN, 'tok');
});

// ── anthropicCredsUsable ─────────────────────────────────────────────────────

for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) {
  test(`${key} alone is sufficient`, () => {
    // SMCP-32: all three short-circuit the same way, so any one of them is enough.
    assert.equal(anthropicCredsUsable({ [key]: 'x' }, '/nonexistent'), true);
  });
}

test('an unexpired OAuth file is sufficient', () => {
  const f = oauthFile({ claudeAiOauth: { accessToken: 'a', expiresAt: FUTURE } });
  assert.equal(anthropicCredsUsable({}, f), true);
});

test('an EXPIRED OAuth token is not usable', () => {
  // Headless mode does not interactively refresh — it prints the login prompt and the
  // session never reads the task. So expiry is a usability answer, not a staleness one.
  const f = oauthFile({ claudeAiOauth: { accessToken: 'a', expiresAt: PAST } });
  assert.equal(anthropicCredsUsable({}, f), false);
});

test('an OAuth file with no accessToken is not usable', () => {
  assert.equal(anthropicCredsUsable({}, oauthFile({ claudeAiOauth: { expiresAt: FUTURE } })), false);
});

test('a missing or malformed OAuth file is not usable, and does not throw', () => {
  assert.equal(anthropicCredsUsable({}, '/nonexistent/creds.json'), false);
  const bad = path.join(tmpdir(), 'bad.json');
  fs.writeFileSync(bad, 'not json');
  assert.equal(anthropicCredsUsable({}, bad), false);
});

// ── preLaunchEnv: the guard itself ───────────────────────────────────────────

test('a directly-launched agent with no bearer token is refused BY NAME', () => {
  const root = withAgentEnv('developer', '# no token here\n');
  const r = preLaunchEnv('developer', null, {}, { envRoot: root, oauthPath: '/nonexistent' });

  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /SCOPED_MCP_BEARER_TOKEN/);
  assert.match((r as { error: string }).error, /developer/);
});

test('a directly-launched agent with no usable Anthropic credential is refused BY NAME', () => {
  const root = withAgentEnv('developer', 'SCOPED_MCP_BEARER_TOKEN=tok\n');
  const r = preLaunchEnv('developer', null, {}, { envRoot: root, oauthPath: '/nonexistent' });

  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /Anthropic credential/);
});

test('the agent env file is layered in — this is what makes the guard passable at all', () => {
  // Measured on forge: the CloudCLI process env has CLAUDE_CODE_OAUTH_TOKEN but NO
  // SCOPED_MCP_BEARER_TOKEN. Without this layering the guard would refuse every
  // non-run-as Start, and the sessions it did allow would 401 anyway.
  const root = withAgentEnv('developer', 'SCOPED_MCP_BEARER_TOKEN=from-agent-env\n');
  const r = preLaunchEnv('developer', null, { CLAUDE_CODE_OAUTH_TOKEN: 'x' }, {
    envRoot: root,
    oauthPath: '/nonexistent',
  });

  assert.equal(r.ok, true);
  assert.equal((r as { env: Record<string, string> }).env.SCOPED_MCP_BEARER_TOKEN, 'from-agent-env');
});

test('the agent env overrides the parent env, as the dispatcher does', () => {
  const root = withAgentEnv('developer', 'SCOPED_MCP_BEARER_TOKEN=agents-own\n');
  const r = preLaunchEnv('developer', null, { SCOPED_MCP_BEARER_TOKEN: 'cloudclis', CLAUDE_CODE_OAUTH_TOKEN: 'x' }, {
    envRoot: root,
    oauthPath: '/nonexistent',
  });

  // Layering order matters: a session must run with the identity of the agent it is,
  // not with whatever token the launching process happened to be holding.
  assert.equal((r as { env: Record<string, string> }).env.SCOPED_MCP_BEARER_TOKEN, 'agents-own');
});

test('the parent env is otherwise preserved', () => {
  const root = withAgentEnv('developer', 'SCOPED_MCP_BEARER_TOKEN=tok\n');
  const r = preLaunchEnv('developer', null, { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: 'x' }, {
    envRoot: root,
    oauthPath: '/nonexistent',
  });

  assert.equal((r as { env: Record<string, string> }).env.PATH, '/usr/bin');
});

// ── SCOPED_MCP_ALERT_* never reaches a session (vikunja#1685) ─────────────────

const ALERT_NAMES = [
  'SCOPED_MCP_ALERT_NTFY_URL',
  'SCOPED_MCP_ALERT_NTFY_TOKEN',
  'SCOPED_MCP_ALERT_MATRIX_HOMESERVER',
  'SCOPED_MCP_ALERT_MATRIX_TOKEN',
  'SCOPED_MCP_ALERT_MATRIX_ROOM',
];

test('scrubChildEnv drops the prefix only, in place', () => {
  const env: Record<string, string | undefined> = {
    SCOPED_MCP_ALERT_NTFY_URL: 'u',
    SCOPED_MCP_ALERT_: 'bare prefix',
    SCOPED_MCP_ALERTS_X: 'keep',
    X_SCOPED_MCP_ALERT_Y: 'keep',
    scoped_mcp_alert_ntfy_url: 'keep',
    SCOPED_MCP_BEARER_TOKEN: 'keep',
  };
  assert.equal(scrubChildEnv(env), env);
  assert.deepEqual(env, {
    SCOPED_MCP_ALERTS_X: 'keep',
    X_SCOPED_MCP_ALERT_Y: 'keep',
    scoped_mcp_alert_ntfy_url: 'keep',
    SCOPED_MCP_BEARER_TOKEN: 'keep',
  });
});

test('a direct launch carries no SCOPED_MCP_ALERT_* from the agent env or the parent env', () => {
  // Every agent .env holds scoped-mcp's alert sinks, and a session's tests posted real
  // alerts with them. The bearer token from the same file must survive.
  const root = withAgentEnv(
    'developer',
    'SCOPED_MCP_BEARER_TOKEN=from-agent-env\n'
      + ALERT_NAMES.map((n) => `${n}="http://127.0.0.1:9/${n}"\n`).join(''),
  );
  const r = preLaunchEnv('developer', null, {
    CLAUDE_CODE_OAUTH_TOKEN: 'x',
    SCOPED_MCP_ALERT_NTFY_URL: 'http://127.0.0.1:9/from-parent',
    SCOPED_MCP_ALERT_EXTRA_SINK: 'from-parent',
  }, { envRoot: root, oauthPath: '/nonexistent' });

  assert.equal(r.ok, true);
  const env = (r as { env: Record<string, string | undefined> }).env;
  assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('SCOPED_MCP_ALERT_')), []);
  assert.equal(env.SCOPED_MCP_BEARER_TOKEN, 'from-agent-env');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'x');
});

// ── the asymmetry that must be preserved ─────────────────────────────────────

test('a RUN-AS agent is not subjected to either check', () => {
  // THE REGRESSION THIS GUARDS. For a run-as agent the credentials are not in this
  // process's env by design — they are in a file only the target user can read, sourced
  // by the launcher as that user. Running these checks here would fail every launch for
  // the one agent whose isolation is working correctly. An empty env and no OAuth file
  // is exactly the state a correctly-isolated steward launch presents.
  const r = preLaunchEnv('steward', 'agent-steward', {}, {
    envRoot: tmpdir(),
    oauthPath: '/nonexistent',
  });

  assert.equal(r.ok, true);
});

test('a run-as agent gets the parent env untouched, with no agent env layered in', () => {
  // sudo scrubs the environment anyway, and reading the agent's file from here would be
  // this process reading a credential it has no business holding.
  const root = withAgentEnv('steward', 'SCOPED_MCP_BEARER_TOKEN=should-not-be-read\n');
  const r = preLaunchEnv('steward', 'agent-steward', { PATH: '/usr/bin' }, {
    envRoot: root,
    oauthPath: '/nonexistent',
  });

  assert.equal(r.ok, true);
  const env = (r as { env: Record<string, string | undefined> }).env;
  // Named explicitly and BEFORE the deepEqual: assert.deepEqual narrows `env` to the
  // expected object's type, so a subsequent lookup of an absent key is a compile error
  // rather than the assertion it is meant to be.
  assert.equal(env.SCOPED_MCP_BEARER_TOKEN, undefined, 'the agent env must not be read here');
  assert.deepEqual(env, { PATH: '/usr/bin' });
});

test('the run-as branch returns the parent env object itself, unscrubbed', () => {
  // sudo scrubs it and the launcher sources the agent's own file, so the run-as path is
  // left exactly as it was (vikunja#1685 is about the direct-launch env only).
  const parent = { PATH: '/usr/bin', SCOPED_MCP_ALERT_NTFY_URL: 'u' };
  const r = preLaunchEnv('steward', 'agent-steward', parent, {
    envRoot: tmpdir(),
    oauthPath: '/nonexistent',
  });

  assert.equal(r.ok, true);
  assert.equal((r as { env: unknown }).env, parent);
  assert.deepEqual(parent, { PATH: '/usr/bin', SCOPED_MCP_ALERT_NTFY_URL: 'u' });
});

test('a fully-credentialled direct launch is allowed', () => {
  const root = withAgentEnv('developer', 'SCOPED_MCP_BEARER_TOKEN=tok\n');
  const f = oauthFile({ claudeAiOauth: { accessToken: 'a', expiresAt: FUTURE } });

  assert.equal(preLaunchEnv('developer', null, {}, { envRoot: root, oauthPath: f }).ok, true);
});

test('an expired OAuth blocks a direct launch even with a bearer token', () => {
  const root = withAgentEnv('developer', 'SCOPED_MCP_BEARER_TOKEN=tok\n');
  const f = oauthFile({ claudeAiOauth: { accessToken: 'a', expiresAt: PAST } });

  assert.equal(preLaunchEnv('developer', null, {}, { envRoot: root, oauthPath: f }).ok, false);
});

// ── launchRefusal: Start launches only live, unfinished work ──────────

import { launchRefusal } from '../launch-guards.ts';

test('Start refuses archived and dead-lettered records', () => {
  assert.match(launchRefusal({ queue_location: 'archive', status: 'approved' }) ?? '', /archive/);
  assert.match(launchRefusal({ queue_location: 'dead-letters', status: 'failed' }) ?? '', /dead-letters/);
});

test('Start refuses a terminal task in the live queue', () => {
  for (const status of ['completed', 'failed', 'cancelled']) {
    assert.match(launchRefusal({ queue_location: 'queue', status }) ?? '', new RegExp(status));
  }
});

test('Start allows an approved task in the live queue', () => {
  assert.equal(launchRefusal({ queue_location: 'queue', status: 'approved' }), null);
  // A record with no location predates queue_location and was read from the live queue.
  assert.equal(launchRefusal({ status: 'approved' }), null);
});

// audit F-01/F-02 (task-queue-plugin-qol-2026-12): the route launched any non-terminal
// task. The UI shows Start only for `approved`, and the dispatcher launches only
// `approved`; the route's rule is now the same.
test('Start refuses every live status but approved', () => {
  for (const status of ['submitted', 'pending-approval', 'in-progress', 'parked', 'routing-failed', '']) {
    assert.match(launchRefusal({ queue_location: 'queue', status }) ?? '', /not approved/, status);
  }
  assert.match(launchRefusal({ queue_location: 'queue' }) ?? '', /not approved/);
});

// ── liveRunRefusal: a second Start of a task whose session is still running ──

import { liveRunRefusal, pidAlive } from '../launch-guards.ts';

const T = 'a5aa2b50-6cba-4334-8158-1f9805f797a3';

test('liveRunRefusal refuses an open run whose pid is alive', () => {
  const r = liveRunRefusal(T, { task_id: T, ended: null, pid: 4242, launched_by: 'plugin' }, (pid) => pid === 4242);
  assert.match(r ?? '', /4242/);
  assert.match(r ?? '', /plugin/);
});

test('liveRunRefusal allows no record, an ended run, a dead pid or a null pid', () => {
  // Any number is "alive"; no pid is not, as pidAlive answers for null.
  const alive = (pid: number | null | undefined): boolean => typeof pid === 'number';
  assert.equal(liveRunRefusal(T, null, alive), null);
  assert.equal(liveRunRefusal(T, { task_id: T, ended: '2026-12-27T00:00:00Z', pid: 1, launched_by: 'plugin' }, alive), null);
  assert.equal(liveRunRefusal(T, { task_id: T, ended: null, pid: 7, launched_by: 'dispatcher' }, () => false), null);
  assert.equal(liveRunRefusal(T, { task_id: T, ended: null, pid: null, launched_by: 'plugin' }, alive), null);
});

test('liveRunRefusal ignores another task that shares the file name prefix', () => {
  const other = 'a5aa2b50-0000-0000-0000-000000000000';
  assert.equal(liveRunRefusal(T, { task_id: other, ended: null, pid: 1, launched_by: 'plugin' }, () => true), null);
});

test('pidAlive: this process is alive, an unused pid is not', () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(2 ** 22 + 1), false);
});

// Audit R2-01 probes: liveness as task-dispatcher's run_alive judges the same records. Each
// fails at 0a04498, where the check read `pid` alone and ignored start ticks.
test('liveRunRefusal refuses when the wrapper pid is dead but the session child_pid is alive', () => {
  const rec = { task_id: T, ended: null, pid: 100, child_pid: 200, child_pid_start_ticks: 55, launched_by: 'dispatcher' };
  const alive = (pid: number | null | undefined, ticks: number | null | undefined): boolean => pid === 200 && ticks === 55;
  assert.match(liveRunRefusal(T, rec, alive) ?? '', /pid 200/);
});

test('liveRunRefusal passes each pid its own start ticks', () => {
  const seen: Array<[unknown, unknown]> = [];
  const rec = { task_id: T, ended: null, pid: 100, pid_start_ticks: 11, child_pid: 200, child_pid_start_ticks: 22, launched_by: 'dispatcher' };
  liveRunRefusal(T, rec, (pid, ticks) => { seen.push([pid, ticks]); return false; });
  assert.deepEqual(seen, [[100, 11], [200, 22]]);
});

test('liveRunRefusal allows a record whose pid and child_pid are both gone', () => {
  const rec = { task_id: T, ended: null, pid: 100, child_pid: 200, launched_by: 'dispatcher' };
  assert.equal(liveRunRefusal(T, rec, () => false), null);
});

import { pidStartTicks, startRefusal } from '../launch-guards.ts';

// comm with spaces and ')' — the parse must split after the LAST ')'.
const STAT = (start: number): string =>
  `4242 (claude (real) x) S 1 4242 4242 0 -1 4194560 100 0 0 0 5 1 0 0 20 0 1 0 ${start} 1000 10 18446744073709551615\n`;

test('pidStartTicks reads field 22 after the last parenthesis', () => {
  assert.equal(pidStartTicks(4242, () => STAT(987654)), 987654);
  assert.equal(pidStartTicks(4242, () => 'garbage'), null);
  assert.equal(pidStartTicks(4242, () => { throw new Error('ENOENT'); }), null);
  assert.equal(pidStartTicks(process.pid), pidStartTicks(process.pid));
  assert.equal(typeof pidStartTicks(process.pid), 'number');
});

test('pidAlive: recorded start ticks that differ mean a reused pid, so not alive', () => {
  assert.equal(pidAlive(4242, 987654, () => STAT(987654)), true);
  assert.equal(pidAlive(4242, 111, () => STAT(987654)), false);
  assert.equal(pidAlive(4242, null, () => STAT(987654)), true);   // no ticks: presence decides
  assert.equal(pidAlive(null, null, () => STAT(1)), false);
  assert.equal(pidAlive(0, null, () => STAT(1)), false);
  const own = pidStartTicks(process.pid);
  assert.equal(pidAlive(process.pid, own), true);
  assert.equal(pidAlive(process.pid, (own ?? 0) + 1), false);
});

// ── startRefusal: the Start route's whole decision (audit R2-01, R2-03) ──

const APPROVED = { queue_location: 'queue', status: 'approved' };
const yes = (pid: number | null | undefined): boolean => typeof pid === 'number';

test('startRefusal launches an approved task with no record on disk', () => {
  assert.equal(startRefusal(T, APPROVED, { kind: 'absent' }, yes), null);
});

test('startRefusal refuses on the task first', () => {
  assert.match(startRefusal(T, { queue_location: 'queue', status: 'parked' }, { kind: 'absent' }, yes) ?? '', /not approved/);
});

test('startRefusal fails closed on an unreadable record and names the file', () => {
  const r = startRefusal(T, APPROVED, { kind: 'unreadable', path: '/x/developer-a5aa2b50.json', reason: 'could not be read as a JSON file' }, () => false);
  assert.match(r ?? '', /can't be read/);
  assert.match(r ?? '', /developer-a5aa2b50\.json/);
});

test('startRefusal refuses a live record and allows an ended one', () => {
  const rec = (ended: string | null) => ({
    kind: 'record' as const,
    loaded: { path: '/x', record: { run_id: 'r', task_id: T, agent: 'developer', launched_by: 'plugin', run_as_user: null, launcher: null, workflow_mode: 'auto', started: '', pid: 4242, ended, exit_code: null, reaped: null, exited: null, outcome: null, log_path: '' } },
  });
  assert.match(startRefusal(T, APPROVED, rec(null), yes) ?? '', /already running/);
  assert.equal(startRefusal(T, APPROVED, rec('2026-12-27T00:00:00Z'), yes), null);
});

// ── startEnv ────────────────────────────────────────────────────────────────

test('startEnv sets the three dispatcher variables on a copy', () => {
  const checked = { PATH: '/bin', FORGE_WORKFLOW_MODE: 'auto' };
  const env = startEnv(checked, { workflowMode: 'semi-auto', runId: 'r1', taskId: 't1' });
  assert.equal(env.FORGE_WORKFLOW_MODE, 'semi-auto', 'an inherited mode is overwritten');
  assert.equal(env.FORGE_RUN_ID, 'r1');
  assert.equal(env.FORGE_TASK_ID, 't1');
  assert.equal(env.PATH, '/bin');
  assert.equal(checked.FORGE_WORKFLOW_MODE, 'auto', 'the checked env is not mutated');
});

test('startEnv drops an inherited FORGE_LAUNCH_KIND without touching its input', () => {
  // For a run-as agent the checked env IS process.env, so it must not be mutated.
  const checked: NodeJS.ProcessEnv = { FORGE_LAUNCH_KIND: 'return' };
  const env = startEnv(checked, { workflowMode: 'auto', runId: 'r', taskId: 't' });
  assert.ok(!('FORGE_LAUNCH_KIND' in env));
  assert.equal(checked.FORGE_LAUNCH_KIND, 'return');
});
