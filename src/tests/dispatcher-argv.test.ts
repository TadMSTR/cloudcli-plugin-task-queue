import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BIN,
  PROMPT,
  dispatcherDirectArgvs,
  normaliseArgv,
  parseArgvElements,
} from '../gates/dispatcher-argv.ts';

// The shape of task-dispatcher's launch_agent_headless() at 3231e51, trimmed.
const CLI_PY = `
def launch_agent_headless(task, path=None, launched_by="dispatcher"):
    prompt = f"You have a pending task (id={task_id}). Check your task queue and proceed."
    if run_as is None:
        argv = ["claude", "-p", "--dangerously-skip-permissions", prompt]
    else:
        argv = [
            "sudo",
            "-n",
        ]
    proc = subprocess.Popen(
        wrap_argv(rec, run_id, ["claude", "-p", "--dangerously-skip-permissions", prompt]),
    )
`;

test('finds the one direct-run argv literal and maps binary and prompt', () => {
  assert.deepEqual(dispatcherDirectArgvs(CLI_PY), [
    { ok: true, argv: [BIN, '-p', '--dangerously-skip-permissions', PROMPT] },
  ]);
});

test('a multi-line or non-claude argv assignment is not the contract', () => {
  // The run-as `argv = [` opens a multi-line list; the fixer site is inline in a call.
  assert.equal(dispatcherDirectArgvs(CLI_PY).length, 1);
  assert.deepEqual(dispatcherDirectArgvs('argv = ["sudo", "-n", prompt]\n'), []);
});

test('nothing found is an empty result, for the gate to fail on', () => {
  assert.deepEqual(dispatcherDirectArgvs('def f():\n    return 1\n'), []);
});

test('a literal it cannot parse is reported, never guessed at', () => {
  const src = '    argv = ["claude", "-p", f"--x={y}", prompt]\n';
  const [r] = dispatcherDirectArgvs(src);
  assert.equal(r.ok, false);
});

test('parseArgvElements accepts strings and a bare prompt, nothing else', () => {
  assert.deepEqual(parseArgvElements(`"claude", '-p', prompt`), ['claude', '-p', PROMPT]);
  assert.deepEqual(parseArgvElements(`"claude", "-p", prompt,`), ['claude', '-p', PROMPT]);
  for (const bad of [
    `"claude", prompt.strip()`,
    `"claude", prompt[0]`,
    `"claude", other`,
    `"claude", *extra`,
    `"claude" "-p"`,
    `"claude",, "-p"`,
    `"claude", "a\\"b"`,
    `"claude", "unterminated`,
  ]) {
    assert.equal(parseArgvElements(bad), null, bad);
  }
});

test('normaliseArgv maps the binary in position 0 and the prompt wherever it is', () => {
  assert.deepEqual(
    normaliseArgv(['/usr/bin/claude', '-p', 'P', '--permission-mode', 'default'], '/usr/bin/claude', 'P'),
    [BIN, '-p', PROMPT, '--permission-mode', 'default'],
  );
});

test('the v0.14.0 argv does not match the dispatcher (the gate must fail on it)', () => {
  const [theirs] = dispatcherDirectArgvs(CLI_PY);
  const old = normaliseArgv(['/b', '-p', 'P', '--permission-mode', 'default'], '/b', 'P');
  assert.ok(theirs.ok);
  assert.notDeepEqual(old, (theirs as { argv: string[] }).argv);
});
