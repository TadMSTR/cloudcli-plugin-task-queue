// The rules the Task Queue tab's refreshes depend on, as pure code so they have tests:
// ordering (Latest), skipping a covered read (coveredByRefresh, watcherScope) and which reads
// a trigger makes (refreshScope). index.ts reads the list, headless runs and dead letters in
// parallel, and parallel reads can resolve in any order; sequential ones could not.

/**
 * How long the backend's queue watcher waits after the last `.yml` change before it
 * broadcasts `tasks`. server.ts's startWatcher and the UI's refresh-skip rule both import
 * this, so the two cannot drift apart.
 */
export const WATCH_DEBOUNCE_MS = 1000;

/**
 * Last-started-wins. `begin()` marks a new load and returns a check that stays true only
 * until the next `begin()`. A load applies its result only if its check is still true, so
 * an older load that resolves late never overwrites what a newer one showed.
 */
export class Latest {
  private generation = 0;
  private retired = false;

  begin(): () => boolean {
    const mine = ++this.generation;
    return () => !this.retired && mine === this.generation;
  }

  /**
   * No load from this instance applies again, pending or later. Called when the tab is
   * unmounted: a read still in flight would otherwise render, and save its view state over
   * the one the next mount restores from (CodeRabbit CR-02).
   */
  retire(): void {
    this.retired = true;
  }
}

/**
 * Whether a watcher `tasks` event is already covered by a refresh that started at
 * `lastLoadStartedAt`, so a second one would re-read what the first already read.
 *
 * The backend broadcasts `watchDebounceMs` after the LAST change in a burst, so that change
 * happened no later than `eventAt - watchDebounceMs`. A refresh that started at or after
 * that point read the queue after the write. The case this exists for is the tab's own
 * button: the mutation returns, its refresh starts, and a second later the watcher reports
 * the same write. A change made elsewhere while no refresh was running still refreshes.
 *
 * Timer lateness and WebSocket latency only make `eventAt` later, which makes the estimated
 * change time later than the real one, so both err toward refreshing, never toward
 * skipping. Both times are on the same clock (`performance.now()` in the browser).
 */
export function coveredByRefresh(
  lastLoadStartedAt: number,
  eventAt: number,
  watchDebounceMs: number = WATCH_DEBOUNCE_MS,
): boolean {
  return lastLoadStartedAt >= eventAt - watchDebounceMs;
}

/**
 * What prompted a refresh. index.ts routes every triggered load through refreshScope(), so
 * the table below decides which reads a trigger makes (0.16.0, vikunja#1897). For a watcher
 * event, watcherScope() narrows the 'watcher' row to the reads no recent load covered.
 */
export type RefreshTrigger =
  | 'mount'
  | 'refresh-button'
  | 'watcher'
  | 'mutation'
  | 'filter'
  | 'page'
  | 'show-finished'
  | 'reset';

/**
 * `list`: the task-list reads only. `all`: those plus headless runs and dead letters.
 *
 * Headless runs and dead letters don't depend on the list's filters, page or checkbox (the
 * runs panel filters on its own agent filter, client side, and runForTask() needs the
 * unfiltered runs), so re-reading them on a view change was wasted work: on 2026-12-28 each
 * of those reads parsed the whole queue upstream. Anything that can mean the queue changed
 * still reads everything.
 */
export function refreshScope(trigger: RefreshTrigger): 'list' | 'all' {
  switch (trigger) {
    case 'filter':
    case 'page':
    case 'show-finished':
    case 'reset':
      return 'list';
    case 'mount':
    case 'refresh-button':
    case 'watcher':
    case 'mutation':
      return 'all';
  }
}

/**
 * Which reads a watcher `tasks` event still needs, given when the latest successful list
 * load and the latest successful secondary load (headless runs and dead letters) started.
 *
 * Each read has its own mark because a list-only load (a filter change) reads the list
 * after a write without reading the secondary data. One shared mark let such a load cover
 * the whole event, so a dead letter that landed while the operator changed a filter stayed
 * off screen until the next uncovered event, which on a quiet queue may never come. Now a
 * covered list skips only the list read.
 */
export function watcherScope(
  listMark: number,
  secondaryMark: number,
  eventAt: number,
  watchDebounceMs: number = WATCH_DEBOUNCE_MS,
): 'none' | 'list' | 'secondary' | 'all' {
  const list = coveredByRefresh(listMark, eventAt, watchDebounceMs);
  const secondary = coveredByRefresh(secondaryMark, eventAt, watchDebounceMs);
  if (list && secondary) return 'none';
  if (list) return 'secondary';
  if (secondary) return 'list';
  return refreshScope('watcher');
}
