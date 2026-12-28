import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import url from 'node:url';

import { Latest, coveredByRefresh, refreshScope, watcherScope, WATCH_DEBOUNCE_MS, type RefreshTrigger } from '../refresh-rules.ts';

test('a stale out-of-order response does not overwrite newer state', async () => {
  // The shape of index.ts's loadList and loadSecondary: begin, await the reads, apply only
  // if still latest.
  const loads = new Latest();
  const state = { tasks: [] as string[] };
  let releaseOld!: (v: string[]) => void;
  let releaseNew!: (v: string[]) => void;

  const load = async (read: Promise<string[]>) => {
    const isLatest = loads.begin();
    const tasks = await read;
    if (!isLatest()) return;
    state.tasks = tasks;
  };

  const older = load(new Promise(r => { releaseOld = r; }));
  const newer = load(new Promise(r => { releaseNew = r; }));
  // The newer refresh answers first, then the older one arrives late.
  releaseNew(['parked']);
  await newer;
  releaseOld(['approved']);
  await older;
  assert.deepEqual(state.tasks, ['parked']);
});

test('in order, each load applies', async () => {
  const loads = new Latest();
  const first = loads.begin();
  assert.equal(first(), true);
  const second = loads.begin();
  assert.equal(first(), false);
  assert.equal(second(), true);
});

test("the tab's own action: a refresh started after the write covers the watcher event", () => {
  // t=0 park written; t=40 mutation returns, refresh starts; the watcher broadcasts at
  // t=1000 (last change + debounce) and the WS event lands at t=1010.
  assert.equal(coveredByRefresh(40, 1010), true);
});

test('a change made elsewhere, with no refresh since, is not covered', () => {
  // Last refresh 30 s ago; an agent writes at t=30000; the event lands at t=31005.
  assert.equal(coveredByRefresh(0, 31005), false);
});

test('a write that lands DURING a refresh is not covered by it', () => {
  // Refresh started at t=100; an agent wrote at t=150, after the refresh read; the event
  // lands at t=1150. The refresh may predate the write, so it must not suppress this.
  assert.equal(coveredByRefresh(100, 1150), false);
});

test('late delivery only errs toward refreshing', () => {
  // Same own-action case as above, but the event is 2 s late. The estimated change time
  // moves later, past the refresh start, so the rule refreshes rather than skipping.
  assert.equal(coveredByRefresh(40, 3010), false);
});

test('the UI rule and the server watcher use the same debounce constant', () => {
  const read = (rel: string) =>
    fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');
  assert.equal(WATCH_DEBOUNCE_MS, 1000);
  assert.match(read('../server.ts'), /\}, WATCH_DEBOUNCE_MS\);/);
  const index = read('../index.ts');
  assert.match(index, /load\(watcherScope\(lastGoodLoadStartedAt, lastGoodSecondaryStartedAt, eventAt\)\);/);
  assert.match(index, /debouncedRefresh\(performance\.now\(\)\)/);
  // Only a refresh whose list read succeeded counts as covering an event.
  assert.match(index, /state\.error = null;\s*lastGoodLoadStartedAt = Math\.max\(lastGoodLoadStartedAt, startedAt\);/);
});

// CodeRabbit CR-02 (task-queue-plugin-qol-2026-12): a read still pending when CloudCLI
// unmounts the tab must not apply, render or save the view over a newer instance's.
test('retire() makes every pending and later load stale', () => {
  const loads = new Latest();
  const pending = loads.begin();
  loads.retire();
  assert.equal(pending(), false);
  assert.equal(loads.begin()(), false);
});

// 0.16.0 (vikunja#1897): a change of view re-reads the list only.
test('refreshScope: view changes read the list only; queue changes read everything', () => {
  const table: Record<RefreshTrigger, 'list' | 'all'> = {
    filter: 'list',
    page: 'list',
    'show-finished': 'list',
    reset: 'list',
    mount: 'all',
    'refresh-button': 'all',
    watcher: 'all',
    mutation: 'all',
  };
  for (const [trigger, scope] of Object.entries(table)) {
    assert.equal(refreshScope(trigger as RefreshTrigger), scope, trigger);
  }
});

const readSrc = (rel: string) =>
  fs.readFileSync(url.fileURLToPath(new URL(rel, import.meta.url)), 'utf-8');

/** The source of `async function <name>(` up to the next function at the same indent. */
function fnBody(src: string, name: string): string {
  const start = src.indexOf(`  async function ${name}(`);
  assert.ok(start >= 0, `${name} not found in index.ts`);
  const rest = src.slice(start + 1);
  const next = rest.search(/\n {2}(async )?function /);
  return next < 0 ? rest : rest.slice(0, next);
}

test('a list-only load makes no headless-runs or dead-letters request', () => {
  const index = readSrc('../index.ts');
  const list = fnBody(index, 'loadList');
  assert.doesNotMatch(list, /headless-runs|dead-letters/);
  assert.doesNotMatch(list, /loadSecondary/);
  // The control: the secondary load does make both reads, so the pattern can match.
  const secondary = fnBody(index, 'loadSecondary');
  assert.match(secondary, /'headless-runs'/);
  assert.match(secondary, /'dead-letters'/);
  // And refresh() goes through load(), which makes the secondary read only for the
  // 'secondary' and 'all' scopes.
  assert.match(index, /function refresh\(trigger: RefreshTrigger\): Promise<void> \{\s*return load\(refreshScope\(trigger\)\);/);
  assert.match(index, /case 'list':\s*return loadList\(\);\s*case 'secondary':\s*return loadSecondary\(\);\s*case 'all':\s*return Promise\.all\(\[loadList\(\), loadSecondary\(\)\]\)/);
});

test('every load goes through refresh(), with the trigger the table expects', () => {
  const index = readSrc('../index.ts');
  // Direct calls: refresh() itself, and loadList()'s own re-read after a page clamp.
  const code = index.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  const direct = [...code.matchAll(/(?<!function )\b(loadList|loadSecondary)\(\)/g)].length;
  assert.equal(direct, 5, "load(): loadList and loadSecondary for 'list'/'secondary' and twice for 'all' (4); the clamp re-read once");
  assert.match(fnBody(index, 'loadList'), /state\.page = fitted;\s*loadList\(\);/);
  assert.doesNotMatch(index, /\bloadTasks\(/);
  for (const [site, trigger] of [
    [/state\.page = 0;\s*refresh\('filter'\);/, 'filter'],
    [/state\.page = clampPage\(page, state\.pageTotal\);\s*refresh\('page'\);/, 'page'],
    [/state\.showFinished = on;\s*state\.page = 0;\s*refresh\('show-finished'\);/, 'show-finished'],
    [/root\.scrollTop = 0;\s*refresh\('reset'\);/, 'reset'],
    [/refresh\('mutation'\),/, 'mutation'],
    [/refresh\('refresh-button'\);/, 'refresh-button'],
    [/refresh\('mount'\);\s*loadRoster\(\);/, 'mount'],
  ] as const) {
    assert.match(index, site, trigger);
  }
});

test('the secondary reads have their own Latest, retired at unmount', () => {
  const index = readSrc('../index.ts');
  assert.match(index, /const secondaryLoads = new Latest\(\);/);
  assert.match(fnBody(index, 'loadSecondary'), /const isLatest = secondaryLoads\.begin\(\);/);
  assert.doesNotMatch(fnBody(index, 'loadList'), /secondaryLoads/);
  assert.match(index, /secondaryLoads\.retire\(\);/);
});

// Security audit, round 1 of task-queue-plugin-view-controls-2026-12: a list-only load must
// not mark the secondary reads as current.
test('watcherScope: each read is skipped only when a load of that read covered the event', () => {
  const at = 5000;
  const covered = at - WATCH_DEBOUNCE_MS; // started right at the latest possible write
  const stale = covered - 1;
  assert.equal(watcherScope(covered, covered, at), 'none');
  // A filter change a moment ago covered the list, not the dead letters.
  assert.equal(watcherScope(covered, stale, at), 'secondary');
  assert.equal(watcherScope(stale, covered, at), 'list');
  assert.equal(watcherScope(stale, stale, at), 'all');
  assert.equal(watcherScope(-Infinity, -Infinity, at), refreshScope('watcher'));
});

test('the secondary mark advances only when both secondary reads succeeded', () => {
  const index = readSrc('../index.ts');
  const secondary = fnBody(index, 'loadSecondary');
  assert.match(secondary, /const startedAt = performance\.now\(\);/);
  assert.match(secondary, /if \(!isLatest\(\)\) return;\s*if \(runs\.status === 'fulfilled' && dead\.status === 'fulfilled'\) \{\s*lastGoodSecondaryStartedAt = Math\.max\(lastGoodSecondaryStartedAt, startedAt\);/);
  // Only loadSecondary moves it; the list load never does.
  assert.equal([...index.matchAll(/lastGoodSecondaryStartedAt = /g)].length, 2, 'the declaration and loadSecondary');
  assert.doesNotMatch(fnBody(index, 'loadList'), /lastGoodSecondaryStartedAt/);
});

test('a run-detail read applies only while that run is still selected', () => {
  const index = readSrc('../index.ts');
  const body = fnBody(index, 'loadRunDetail');
  assert.match(index, /const runLoads = new Latest\(\);/);
  assert.match(body, /const isLatest = runLoads\.begin\(\);/);
  // Both outcomes, success and failure, check before touching state.
  const guards = [...body.matchAll(/if \(!isLatest\(\) \|\| state\.selectedRunId !== id\) return;/g)].length;
  assert.equal(guards, 2);
  assert.ok(body.indexOf('return;') < body.indexOf('state.selectedRunId = null;'), 'the failure guard comes first');
  assert.ok(body.lastIndexOf('return;') < body.indexOf('state.selectedRun = run;'), 'the success guard comes first');
  assert.match(index, /runLoads\.retire\(\);/);
});
