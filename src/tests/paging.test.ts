import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RECENT_PAGE_SIZE,
  OPEN_STATUSES,
  FINISHED_STATUSES,
  clampPage,
  isFlatList,
  listCountLabel,
  listQuery,
  offsetUnsupported,
  pageCount,
  pageOffset,
  queryInt,
  readPage,
  serverFilters,
  showFinishedOverridden,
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

test('listQuery, unfiltered: finished off reads Open only, with no Recent read', () => {
  assert.deepEqual(listQuery(NONE, false, 0), { readOpen: true, page: null });
  assert.deepEqual(listQuery(NONE, false, 4), { readOpen: true, page: null }, 'the page is irrelevant');
});

test('listQuery, unfiltered: finished on reads Open plus a page of Recent', () => {
  assert.deepEqual(listQuery(NONE, true, 2), {
    readOpen: true,
    page: { status: FINISHED_STATUSES, limit: RECENT_PAGE_SIZE, offset: 100 },
  });
});

test('listQuery, flat: finished off reads the page under the open statuses', () => {
  assert.deepEqual(listQuery({ ...NONE, agent: 'writer' }, false, 0), {
    readOpen: false,
    page: { agent: 'writer', status: OPEN_STATUSES, limit: RECENT_PAGE_SIZE, offset: 0 },
  });
  assert.deepEqual(listQuery({ ...NONE, taskType: 'build' }, false, 1), {
    readOpen: false,
    page: { type: 'build', status: OPEN_STATUSES, limit: RECENT_PAGE_SIZE, offset: 50 },
  });
});

test('listQuery, flat: finished on sends no status parameter', () => {
  assert.deepEqual(listQuery({ ...NONE, agent: 'writer', taskType: 'docs' }, true, 0), {
    readOpen: false,
    page: { agent: 'writer', type: 'docs', limit: RECENT_PAGE_SIZE, offset: 0 },
  });
});

test('listQuery: an explicit status filter wins over the checkbox', () => {
  for (const showFinished of [false, true]) {
    assert.deepEqual(listQuery({ ...NONE, status: 'completed' }, showFinished, 0), {
      readOpen: false,
      page: { status: 'completed', limit: RECENT_PAGE_SIZE, offset: 0 },
    }, `showFinished=${showFinished}`);
    assert.deepEqual(listQuery({ ...NONE, agent: 'writer', status: 'approved' }, showFinished, 0).page,
      { agent: 'writer', status: 'approved', limit: RECENT_PAGE_SIZE, offset: 0 });
  }
  assert.equal(showFinishedOverridden({ ...NONE, status: 'completed' }), true);
  assert.equal(showFinishedOverridden({ ...NONE, agent: 'writer' }), false);
  assert.equal(showFinishedOverridden(NONE), false);
});

test('listQuery: the mode filter never reaches the query', () => {
  for (const showFinished of [false, true]) {
    for (const base of [NONE, { ...NONE, agent: 'writer' }, { ...NONE, status: 'failed' }]) {
      assert.deepEqual(
        listQuery({ ...base, mode: 'auto' }, showFinished, 3),
        listQuery(base, showFinished, 3),
        JSON.stringify({ base, showFinished }),
      );
    }
  }
  // And the open read never takes the mode either: it is the same with or without it.
  assert.equal(listQuery({ ...NONE, mode: 'auto' }, false, 0).readOpen, true);
});

test('listQuery: with finished off, no read asks for a terminal status', () => {
  for (const f of [NONE, { ...NONE, agent: 'writer' }, { ...NONE, taskType: 'build' }]) {
    const q = listQuery(f, false, 0);
    const status = q.page?.status;
    assert.ok(status === undefined || status === OPEN_STATUSES, JSON.stringify(q));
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

// Security audit, round 1 of task-queue-plugin-view-controls-2026-12: with the box off, the
// header must say that finished tasks are left out.
test('listCountLabel says when finished tasks are hidden', () => {
  const agent = { ...NONE, agent: 'developer' };
  const status = { ...NONE, status: 'failed' };
  assert.equal(listCountLabel(NONE, false, 7, 0, false), '7 open · finished hidden');
  assert.equal(listCountLabel(NONE, true, 7, 120, true), '7 open, 120 finished');
  // Box on but no page read (a failed first read): nothing is hidden, so no marker.
  assert.equal(listCountLabel(NONE, true, 7, 0, false), '7 open');
  assert.equal(listCountLabel(agent, false, 0, 3, true), '3 open matching · finished hidden');
  assert.equal(listCountLabel(agent, true, 0, 30, true), '30 matching');
  // An explicit status filter overrides the box: what it names is what is read.
  assert.equal(listCountLabel(status, false, 0, 4, true), '4 matching');
  // The mode filter is client side, so it leaves the unfiltered shape.
  assert.equal(listCountLabel({ ...NONE, mode: 'auto' }, false, 2, 0, false), '2 open · finished hidden');
});
