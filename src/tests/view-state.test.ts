import assert from 'node:assert/strict';
import test from 'node:test';

import {
  VIEW_STATE_KEY,
  defaultViewState,
  isResetState,
  loadViewState,
  parseViewState,
  resetViewState,
  saveViewState,
  serialiseViewState,
  type ViewState,
  type ViewStorage,
} from '../view-state.ts';
import { MAX_SEEN_AGENTS } from '../agent-options.ts';

const FULL: ViewState = {
  selectedTaskId: 'b0845e52-f93c-4685-b599-53b558b18e1f',
  selectedRunId: 'writer-45bcd640',
  filters: { agent: 'writer', status: 'approved', taskType: 'docs', mode: 'manual-then-auto' },
  runAgentFilter: 'security',
  page: 3,
  scroll: { list: 1234.5, detail: 80 },
  deadLettersExpanded: true,
  seenAgents: ['developer', 'security', 'writer'],
  showFinished: true,
};

function stored(over: Record<string, unknown>): string {
  return JSON.stringify({ ...JSON.parse(serialiseViewState(FULL)), ...over });
}

test('the key is versioned and namespaced', () => {
  assert.equal(VIEW_STATE_KEY, 'cloudcli-plugin-task-queue:view:v1');
});

test('round trip', () => {
  assert.deepEqual(parseViewState(serialiseViewState(FULL)), FULL);
});

test('nothing stored, junk, or a non-object is the default view', () => {
  for (const raw of [null, '', '{', 'null', '[]', '42', '"x"']) {
    assert.deepEqual(parseViewState(raw), defaultViewState(), String(raw));
  }
});

test('a different version is ignored whole', () => {
  assert.deepEqual(parseViewState(stored({ v: 2 })), defaultViewState());
  assert.deepEqual(parseViewState(stored({ v: '1' })), defaultViewState());
  const { v: _v, ...noVersion } = JSON.parse(serialiseViewState(FULL));
  assert.deepEqual(parseViewState(JSON.stringify(noVersion)), defaultViewState());
});

test('a bad id is dropped; the rest of the view survives', () => {
  for (const bad of ['../etc/passwd', 'a b', '', 'x'.repeat(129), 42, {}, '<img src=x>']) {
    const v = parseViewState(stored({ selectedTaskId: bad, selectedRunId: bad }));
    assert.equal(v.selectedTaskId, null, JSON.stringify(bad));
    assert.equal(v.selectedRunId, null);
    assert.deepEqual(v.filters, FULL.filters, 'other fields are kept');
  }
});

test('each filter is checked against the vocabulary, one by one', () => {
  const v = parseViewState(stored({
    filters: { agent: 'Writer!', status: 'pending', taskType: 'quick-fix', mode: 'review' },
  }));
  assert.deepEqual(v.filters, { agent: '', status: '', taskType: '', mode: '' });
  const partly = parseViewState(stored({ filters: { ...FULL.filters, status: 'done' } }));
  assert.deepEqual(partly.filters, { ...FULL.filters, status: '' });
  assert.deepEqual(parseViewState(stored({ filters: null })).filters, defaultViewState().filters);
  assert.equal(parseViewState(stored({ runAgentFilter: '__proto__' })).runAgentFilter, '');
});

test('page must be a non-negative integer, within a bound', () => {
  for (const bad of [-1, 1.5, '3', null, 1e9, NaN, Infinity]) {
    assert.equal(parseViewState(stored({ page: bad })).page, 0, String(bad));
  }
  assert.equal(parseViewState(stored({ page: 0 })).page, 0);
});

test('scroll offsets must be finite, non-negative and bounded', () => {
  for (const bad of [-5, '10', null, 1e12, NaN]) {
    const v = parseViewState(stored({ scroll: { list: bad, detail: bad } }));
    assert.deepEqual(v.scroll, { list: 0, detail: 0 }, String(bad));
  }
  assert.deepEqual(parseViewState(stored({ scroll: 'x' })).scroll, { list: 0, detail: 0 });
});

test('deadLettersExpanded is true only for a literal true', () => {
  for (const v of ['true', 1, {}]) {
    assert.equal(parseViewState(stored({ deadLettersExpanded: v })).deadLettersExpanded, false);
  }
});

test('seenAgents: a non-array is empty; bad entries are dropped; the rest of the view survives', () => {
  for (const bad of [null, 'writer', 42, {}, { 0: 'writer' }, true]) {
    const v = parseViewState(stored({ seenAgents: bad }));
    assert.deepEqual(v.seenAgents, [], JSON.stringify(bad));
    assert.deepEqual(v.filters, FULL.filters, 'other fields are kept');
  }
  const mixed = parseViewState(stored({
    seenAgents: ['writer', 42, null, {}, ['developer'], 'Writer!', '__proto__', '<img src=x>', 'x'.repeat(33), 'developer', 'writer'],
  }));
  assert.deepEqual(mixed.seenAgents, ['developer', 'writer']);
});

test('seenAgents is capped', () => {
  const many = Array.from({ length: MAX_SEEN_AGENTS * 10 }, (_, i) => `agent${String(i).padStart(4, '0')}`);
  const v = parseViewState(stored({ seenAgents: many }));
  assert.equal(v.seenAgents.length, MAX_SEEN_AGENTS);
  assert.deepEqual(v.seenAgents, many.slice(0, MAX_SEEN_AGENTS));
});

// Audit F-02: the pre-slice bounds how many stored entries are inspected, not only how many
// are kept. A valid name past MAX_SEEN_AGENTS * 4 invalid ones is never reached.
test('seenAgents inspects at most MAX_SEEN_AGENTS * 4 stored entries', () => {
  const junk = Array.from({ length: MAX_SEEN_AGENTS * 4 }, () => 'Bad Name');
  assert.deepEqual(parseViewState(stored({ seenAgents: [...junk, 'writer'] })).seenAgents, []);
  assert.deepEqual(parseViewState(stored({ seenAgents: [...junk.slice(1), 'writer'] })).seenAgents, ['writer']);
});

test('a 0.15.0 view (no seenAgents) parses its other fields, with seenAgents empty', () => {
  const { seenAgents: _s, ...old } = JSON.parse(serialiseViewState(FULL));
  assert.deepEqual(parseViewState(JSON.stringify(old)), { ...FULL, seenAgents: [] });
});

test('showFinished defaults to off', () => {
  assert.equal(defaultViewState().showFinished, false);
});

test('showFinished is true only for a literal true', () => {
  for (const bad of ['true', 1, null, {}, [], 'yes']) {
    assert.equal(parseViewState(stored({ showFinished: bad })).showFinished, false, JSON.stringify(bad));
  }
  assert.equal(parseViewState(stored({ showFinished: true })).showFinished, true);
  assert.equal(parseViewState(stored({ showFinished: false })).showFinished, false);
});

test('a 0.15.1 view (no showFinished) parses its other fields, with showFinished off', () => {
  const { showFinished: _f, ...old } = JSON.parse(serialiseViewState(FULL));
  assert.deepEqual(parseViewState(JSON.stringify(old)), { ...FULL, showFinished: false });
});

test('resetViewState clears the view and keeps seenAgents and deadLettersExpanded', () => {
  const r = resetViewState(FULL);
  assert.deepEqual(r, {
    ...defaultViewState(),
    seenAgents: FULL.seenAgents,
    deadLettersExpanded: true,
  });
  // Each cleared field, named, so a field added later without a reset decision shows up here.
  assert.equal(r.selectedTaskId, null);
  assert.equal(r.selectedRunId, null);
  assert.deepEqual(r.filters, { agent: '', status: '', taskType: '', mode: '' });
  assert.equal(r.runAgentFilter, '');
  assert.equal(r.page, 0);
  assert.deepEqual(r.scroll, { list: 0, detail: 0 });
  assert.equal(r.showFinished, false);
  // A copy, not the caller's array.
  assert.notEqual(r.seenAgents, FULL.seenAgents);
  assert.equal(resetViewState({ ...FULL, deadLettersExpanded: false }).deadLettersExpanded, false);
});

test('isResetState: true at the reset view, false when any reset field differs', () => {
  assert.equal(isResetState(defaultViewState()), true);
  assert.equal(isResetState(resetViewState(FULL)), true, 'seenAgents and deadLettersExpanded do not count');
  assert.equal(isResetState(FULL), false);
  const base = resetViewState(FULL);
  const changed: ViewState[] = [
    { ...base, selectedTaskId: 'abc' },
    { ...base, selectedRunId: 'writer-1' },
    { ...base, filters: { ...base.filters, agent: 'writer' } },
    { ...base, filters: { ...base.filters, mode: 'auto' } },
    { ...base, runAgentFilter: 'writer' },
    { ...base, page: 1 },
    { ...base, scroll: { list: 10, detail: 0 } },
    { ...base, scroll: { list: 0, detail: 10 } },
    { ...base, showFinished: true },
  ];
  for (const v of changed) assert.equal(isResetState(v), false, JSON.stringify(v));
});

test('a broken store never throws: load gives the default, save gives up quietly', () => {
  const broken: ViewStorage = {
    getItem: () => { throw new Error('SecurityError'); },
    setItem: () => { throw new Error('QuotaExceededError'); },
  };
  assert.deepEqual(loadViewState(broken), defaultViewState());
  assert.doesNotThrow(() => saveViewState(broken, FULL));
  assert.deepEqual(loadViewState(null), defaultViewState());
  assert.doesNotThrow(() => saveViewState(null, FULL));
});

test('save then load through a store returns the same view', () => {
  const m = new Map<string, string>();
  const store: ViewStorage = { getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } };
  saveViewState(store, FULL);
  assert.ok(m.has(VIEW_STATE_KEY));
  assert.deepEqual(loadViewState(store), FULL);
});
