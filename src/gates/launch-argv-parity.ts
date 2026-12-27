/**
 * Assert a plugin Start launches a directly-run agent with task-dispatcher's argv.
 *
 * WHY THIS EXISTS (#1018, #588; task-queue-plugin-qol-2026-12)
 *
 * The dispatcher launches a direct-run agent as
 * `claude -p --dangerously-skip-permissions <prompt>`. Until v0.15.0 this plugin launched
 * the same agents with `claude -p <prompt> --permission-mode default` (Auto) or `plan`
 * (Review). Under `default` every tool call waits for an approval a headless `-p` session
 * cannot get; under `plan` an MCP call is not read-only and is refused. Either way the
 * session's first `get_task` failed and it exited having done nothing. Both Start buttons
 * were broken for months while every unit test passed, because the tests asserted the
 * argv this plugin chose, not the argv that works. The argv that works is the
 * dispatcher's, and this gate compares against it.
 *
 * HOW
 *
 * Same direction and mechanism as `launch-policy-corpus.ts`: read task-dispatcher's
 * `src/task_dispatcher/cli.py` from its `main` over HTTPS, extract the
 * `argv = ["claude", ...]` literal textually (`dispatcher-argv.ts`, which has its own
 * tests), and compare it with `buildLaunchArgv()` for a directly-launched agent, with the
 * binary path and the prompt mapped to placeholders. The prompt's POSITION is compared;
 * its text is not (the dispatcher's prompt is its own, and the plugin's is `startPrompt`).
 * Nothing fetched is executed.
 *
 * DELIBERATELY NOT SKIPPABLE
 *
 * No network means exit 2, not a pass. Zero matching literals, or more than one, or one
 * that will not parse, is the extraction being broken or the contract having moved, and
 * fails rather than reporting a vacuous pass.
 *
 * CONSEQUENCE WORTH KNOWING: this tracks task-dispatcher's `main`. If the dispatcher changes
 * its argv, this repo's CI goes red on the next push. That is the alarm: change
 * `buildLaunchArgv` to match. Do not edit this gate to make it pass.
 *
 * Run: `npm run gate:argv`. Its own CI step, not part of `npm test`, like the other gates.
 */

import { buildLaunchArgv, type AgentLaunch } from '../launch-policy.ts';
import { dispatcherDirectArgvs, normaliseArgv } from './dispatcher-argv.ts';

// `main` is the contract. The override is for a paired change that lands here first; CI
// MUST NOT SET IT (see launch-policy-corpus.ts for the same rule).
const UPSTREAM_REF = process.env.TASK_DISPATCHER_REF ?? 'main';

if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(UPSTREAM_REF) || UPSTREAM_REF.includes('..')) {
  console.error(`FATAL: refusing TASK_DISPATCHER_REF=${JSON.stringify(UPSTREAM_REF)} — not a plain git ref`);
  process.exit(2);
}

const UPSTREAM_URL =
  `https://raw.githubusercontent.com/TadMSTR/task-dispatcher/${UPSTREAM_REF}/src/task_dispatcher/cli.py`;

async function fetchSource(): Promise<string> {
  try {
    // SECURITY[accepted]: no `redirect: "manual"`, the same accepted SSRF-02 deviation as
    // vocabulary-parity.ts and launch-policy-corpus.ts, for the same reasons: host and path
    // are literals, the ref is charset-checked and `..`-rejected, and the response is
    // parsed as text and never executed.
    const resp = await fetch(UPSTREAM_URL, { signal: AbortSignal.timeout(30_000) });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.text();
  } catch (err) {
    console.error(`FATAL: could not read task-dispatcher's launch code at ${UPSTREAM_URL}`);
    console.error(`       ${(err as Error).name}: ${(err as Error).message}`);
    console.error('       A hard failure on purpose: see the header.');
    process.exit(2);
  }
}

async function main(): Promise<number> {
  console.log('direct-run launch argv parity (plugin ↔ task-dispatcher)');
  console.log(`  upstream: ${UPSTREAM_URL}`);
  if (UPSTREAM_REF !== 'main') {
    console.log(
      `  NOTE: comparing against ref ${JSON.stringify(UPSTREAM_REF)}, NOT main. This is a `
      + 'pre-merge check and does not prove parity with what is deployed.',
    );
  }

  const found = dispatcherDirectArgvs(await fetchSource());
  const bad = found.filter(f => !f.ok);
  if (found.length === 0) {
    console.error('FATAL: no `argv = ["claude", ...]` literal found — the extraction is broken, not the argv.');
    return 2;
  }
  if (bad.length > 0) {
    for (const b of bad) if (!b.ok) console.error(`FATAL: cannot parse dispatcher argv line: ${b.line}`);
    return 2;
  }
  if (found.length > 1) {
    console.error(`FATAL: ${found.length} \`argv = ["claude", ...]\` literals found; expected exactly one.`);
    for (const f of found) if (f.ok) console.error(`  ${JSON.stringify(f.argv)}`);
    return 2;
  }
  const theirs = (found[0] as { ok: true; argv: string[] }).argv;

  const bin = '/usr/bin/claude';
  const prompt = 'PROMPT-SENTINEL';
  const direct: AgentLaunch = { projectDir: '/home/testuser/.claude/projects/x', runAsUser: null, launcher: null };
  const ours = normaliseArgv(buildLaunchArgv(direct, 'auto', prompt, bin).argv, bin, prompt);

  console.log(`  dispatcher: ${JSON.stringify(theirs)}`);
  console.log(`  plugin:     ${JSON.stringify(ours)}`);
  if (JSON.stringify(ours) !== JSON.stringify(theirs)) {
    console.error('');
    console.error(
      'LAUNCH ARGV DRIFT: a plugin Start would launch a direct-run agent differently from the '
      + 'dispatcher. Fix buildLaunchArgv() in src/launch-policy.ts to match. Do not edit this gate.',
    );
    return 1;
  }
  console.log('');
  console.log('argv matches');
  return 0;
}

process.exit(await main());
