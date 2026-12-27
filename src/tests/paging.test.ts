import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RECENT_PAGE_SIZE,
  OPEN_STATUSES,
  FINISHED_STATUSES,
  clampPage,
  isFlatList,
  offsetUnsupported,
  pageCount,
  pageOffset,
  queryInt,
  readPage,
  serverFilters,
} from '../paging.ts';
import { tasksQuery, type ControlApiResult } from '../control-api.ts';

const NONE = { agent: '', status: '', taskType: '', mode: '' };

// The exact refusal task-queue-mcp 0.21.0 sends for a parameter it does not know
// (src/server.py http_list_tasks).
const OLD_SERVER_400: ControlApiResult = {
  status: 400,
  data: {
    ok: false,
    error: "unknown query parameter(s) ['offset']. Valid: ['include_archived', 'include_dead_letters', "
      + "'limit', 'source_agent', 'status', 'target_agent', 'task_type']",
  },
};

test('page size is 50', () => {
  assert.equal(RECENT_PAGE_SIZE, 50);
});

test('pageCount: never less than one page, ceil above', () => {
  assert.equal(pageCount(0), 1);
  assert.equal(pageCount(-3), 1);
  assert.equal(pageCount(NaN), 1);
  assert.equal(pageCount(1), 1);
  assert.equal(pageCount(50), 1);
  assert.equal(pageCount(51), 2);
  assert.equal(pageCount(951), 20);
  assert.equal(pageCount(10, 3), 4);
});

test('pageOffset is page × size', () => {
  assert.equal(pageOffset(0), 0);
  assert.equal(pageOffset(1), 50);
  assert.equal(pageOffset(19), 950);
  assert.equal(pageOffset(-1), 0);
});

test('clampPage keeps a page in range; a shrunken list lands on its last page', () => {
  assert.equal(clampPage(0, 0), 0);
  assert.equal(clampPage(3, 951), 3);
  assert.equal(clampPage(19, 951), 19);
  assert.equal(clampPage(20, 951), 19, 'one past the end');
  assert.equal(clampPage(7, 120), 2, 'the list shrank under the page');
  assert.equal(clampPage(-1, 951), 0);
  assert.equal(clampPage(1.5, 951), 0);
});

test('the last page of 951 is the 1 record past 950', () => {
  const last = pageCount(951) - 1;
  assert.equal(pageOffset(last), 950);
  assert.equal(951 - pageOffset(last), 1);
});

test('section statuses split the vocabulary with nothing in both', () => {
  const open = OPEN_STATUSES.split(',');
  const done = FINISHED_STATUSES.split(',');
  assert.deepEqual(done.sort(), ['cancelled', 'completed', 'failed']);
  assert.ok(open.includes('routing-failed') && open.includes('parked'));
  assert.equal(open.filter(s => done.includes(s)).length, 0);
});

test('only agent, status and type are server-side filters; mode is not', () => {
  assert.deepEqual(serverFilters(NONE), {});
  assert.equal(isFlatList(NONE), false);
  assert.equal(isFlatList({ ...NONE, mode: 'auto' }), false);
  assert.deepEqual(
    serverFilters({ agent: 'writer', status: 'failed', taskType: 'docs', mode: 'auto' }),
    { agent: 'writer', status: 'failed', type: 'docs' },
  );
  for (const f of [{ agent: 'writer' }, { status: 'approved' }, { taskType: 'build' }]) {
    assert.equal(isFlatList({ ...NONE, ...f }), true, JSON.stringify(f));
  }
});

test('offsetUnsupported matches the old server refusing offset, and nothing else', () => {
  assert.equal(offsetUnsupported(OLD_SERVER_400), true);
  // Other 400s are real errors and must surface, not be retried as page 1.
  assert.equal(offsetUnsupported({ status: 400, data: { error: 'offset must be 0 or more, got -1' } }), false);
  assert.equal(offsetUnsupported({ status: 400, data: { error: "unknown query parameter(s) ['stauts']" } }), false);
  assert.equal(offsetUnsupported({ status: 400, data: { error: 'Invalid status filter' } }), false);
  assert.equal(offsetUnsupported({ status: 502, data: OLD_SERVER_400.data }), false);
  assert.equal(offsetUnsupported({ status: 400, data: null }), false);
});

function stub(answers: (params: Record<string, unknown>) => ControlApiResult) {
  const calls: string[] = [];
  const get = async (params: Record<string, string | number | undefined>) => {
    calls.push(tasksQuery(params));
    return answers(params);
  };
  return { get, calls };
}

test('readPage on a new server: one call, offset sent', async () => {
  const ok: ControlApiResult = { status: 200, data: { tasks: [], count: 0, truncated: false } };
  const { get, calls } = stub(() => ok);
  const r = await readPage(get, { status: 'completed', limit: 50, offset: 100 });
  assert.equal(r.offsetUnsupported, false);
  assert.equal(r.result, ok);
  assert.deepEqual(calls, ['/tasks?status=completed&limit=50&offset=100']);
});

test('readPage on an old server: retries once without offset and says so', async () => {
  const page1: ControlApiResult = { status: 200, data: { tasks: [{ id: 'a' }], count: 951, truncated: true } };
  const { get, calls } = stub(p => ('offset' in p ? OLD_SERVER_400 : page1));
  const r = await readPage(get, { status: 'completed', limit: 50, offset: 50 });
  assert.equal(r.offsetUnsupported, true);
  assert.equal(r.result, page1);
  assert.deepEqual(calls, [
    '/tasks?status=completed&limit=50&offset=50',
    '/tasks?status=completed&limit=50',
  ]);
});

test('readPage does not retry a read that sent no offset, or another 400', async () => {
  const bad: ControlApiResult = { status: 400, data: { error: 'Invalid status filter' } };
  let s = stub(() => OLD_SERVER_400);
  let r = await readPage(s.get, { status: 'approved', limit: 1000 });
  assert.deepEqual([r.offsetUnsupported, s.calls.length], [false, 1]);
  s = stub(() => bad);
  r = await readPage(s.get, { status: 'bogus', offset: 0 });
  assert.deepEqual([r.offsetUnsupported, r.result, s.calls.length], [false, bad, 1]);
});

test('queryInt: absent, in range, and refused (never clamped)', () => {
  assert.equal(queryInt(null, 0, 10), undefined);
  assert.equal(queryInt('0', 0, 10), 0);
  assert.equal(queryInt('10', 0, 10), 10);
  for (const raw of ['11', '-1', '1.5', '', ' 1', '1e3', '0x10', 'abc', '99999999999999999']) {
    assert.equal(queryInt(raw, 0, 10), null, raw);
  }
  assert.equal(queryInt('0', 1, 1000), null);
});
