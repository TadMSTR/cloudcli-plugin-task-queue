import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_SEEN_AGENTS,
  agentOptions,
  parseRoster,
  rememberAgents,
  rosterNames,
} from '../agent-options.ts';

const UNFILTERED = ['developer', 'research', 'security', 'sysadmin', 'writer'];

test("the ticket's test: a filtered render still offers every agent of the unfiltered set", () => {
  // An unfiltered load, then the operator picks `writer`: the API returns writer's rows only.
  const seen = rememberAgents([], ['sysadmin', 'writer', 'developer', 'research', 'security', 'writer']);
  const options = agentOptions({ roster: [], seen, loaded: ['writer', 'writer'], selected: 'writer' });
  assert.deepEqual(options, UNFILTERED);
});

test('a restored filter with nothing seen still offers every roster agent', () => {
  // The tab opens with `writer` restored from sessionStorage: no unfiltered load has happened.
  const options = agentOptions({ roster: UNFILTERED, seen: [], loaded: ['writer'], selected: 'writer' });
  assert.deepEqual(options, UNFILTERED);
});

test('an agent only in the loaded rows, not in the roster, is offered', () => {
  const options = agentOptions({ roster: ['developer', 'writer'], seen: [], loaded: ['steward'], selected: '' });
  assert.deepEqual(options, ['developer', 'steward', 'writer']);
});

test('the selected agent is offered even when no source lists it', () => {
  assert.deepEqual(agentOptions({ roster: [], seen: [], loaded: [], selected: 'writer' }), ['writer']);
});

test('a name failing the agent-name shape is dropped, from any source', () => {
  const bad = ['', 'Writer', '1dev', 'a b', '<img src=x>', 'x'.repeat(33), '../etc',
    // Audit F-02: JS `$` without the m flag doesn't match before a trailing newline; pin it.
    'writer\n', '\nwriter', 'writer\r'];
  for (const name of bad) {
    for (const source of ['roster', 'seen', 'loaded', 'selected'] as const) {
      // `writer` stays in every other source, and beside the bad name in this one.
      const sources = {
        roster: ['writer'], seen: ['writer'], loaded: ['writer'], selected: 'writer',
        [source]: source === 'selected' ? name : [name, 'writer'],
      };
      assert.deepEqual(agentOptions(sources), ['writer'], `${source}: ${JSON.stringify(name)}`);
    }
  }
});

test('an empty roster degrades to the loaded rows and the selection, plus the seen set', () => {
  const options = agentOptions({ roster: [], seen: ['research'], loaded: ['developer', 'sysadmin'], selected: 'sysadmin' });
  assert.deepEqual(options, ['developer', 'research', 'sysadmin']);
});

test('the options are sorted and de-duplicated', () => {
  const options = agentOptions({ roster: ['writer', 'developer'], seen: ['writer'], loaded: ['developer'], selected: 'writer' });
  assert.deepEqual(options, ['developer', 'writer']);
});

test('rememberAgents keeps what it had, adds what a load showed, and stops at the cap', () => {
  assert.deepEqual(rememberAgents(['writer'], ['developer', 'writer']), ['developer', 'writer']);
  const many = Array.from({ length: MAX_SEEN_AGENTS + 10 }, (_, i) => `agent${String(i).padStart(3, '0')}`);
  const kept = rememberAgents([], many);
  assert.equal(kept.length, MAX_SEEN_AGENTS);
  // Full: an existing entry is never pushed out by a new one.
  assert.deepEqual(rememberAgents(kept, ['zzz']), kept);
});

test('rosterNames: the policy keys only, never a policy value', () => {
  const policy = {
    writer: { projectDir: '/home/ted/.claude/projects/writer', runAsUser: 'agent-writer', launcher: '/usr/local/sbin/forge/run-writer' },
    developer: { projectDir: '/home/ted/.claude/projects/developer', runAsUser: null, launcher: null },
  };
  const names = rosterNames(policy);
  assert.deepEqual(names, ['developer', 'writer']);
  const body = JSON.stringify({ agents: names });
  for (const leak of ['projectDir', '/home/', 'agent-writer', 'launcher', '/usr/local/']) {
    assert.ok(!body.includes(leak), leak);
  }
});

test('rosterNames: an unusable policy is an empty roster', () => {
  assert.deepEqual(rosterNames(null), []);
  assert.deepEqual(rosterNames({}), []);
});

test('parseRoster takes only a list of agent names and is [] for anything else', () => {
  assert.deepEqual(parseRoster({ agents: ['writer', 'developer'] }), ['developer', 'writer']);
  assert.deepEqual(parseRoster({ agents: ['writer', 42, 'Bad Name', null] }), ['writer']);
  for (const junk of [null, undefined, 42, 'x', [], {}, { agents: 'writer' }, { agents: null }]) {
    assert.deepEqual(parseRoster(junk), [], JSON.stringify(junk));
  }
});
