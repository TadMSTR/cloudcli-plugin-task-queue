// The Task Queue tab's paged list, as pure code so it has tests (Phase 4,
// task-queue-plugin-qol-2026-12).
//
// WHY PAGES
//
// The tab used to read one page of up to 1,000 records on every refresh and render all of
// them. On 2026-12-27 the live queue held 1,047 records, 86 of them open, so the list was
// cut and the tail was out of reach, and rendering a thousand rows is what made the tab lag
// (#1003). The volume is real (archiving works), so the list pages instead.
//
// THE SHAPE
//
// With no server-side filter, the list has two sections:
//   Open    every non-terminal task, one read, unpaged (the API's page ceiling still
//           applies, and its `truncated` is shown if the open set ever reaches it);
//   Recent  terminal tasks, newest first, RECENT_PAGE_SIZE per page, from `offset`.
// With an agent, status or type filter set, it is one flat list under that filter, paged
// the same way. The mode filter is not a server-side filter (GET /tasks has no
// workflow_mode parameter), so it narrows the rows already read rather than changing the
// query.
//
// SHOW FINISHED (0.16.0, vikunja#1897)
//
// Most of the queue is finished records. With "Show finished" off (the default), the list
// reads none: unfiltered, only the Open section is read and Recent isn't shown; under an
// agent or type filter, the flat page is read with the open statuses only. An explicit
// status filter always wins over the checkbox. See listQuery().
//
// OLD SERVERS
//
// `offset` arrived in task-queue-mcp 0.22.0. Before that, GET /tasks refuses any unknown
// parameter with a 400 naming it: refusing is that server's deliberate design, so an old
// server answers a paged read with exactly that. readPage() retries once without
// `offset` and says so, and the tab shows page 1 with a one-line notice. The plugin and
// the server deploy separately, so this is the normal state between the two.

import type { ControlApiResult } from './control-api.ts';
import type { TaskFilters } from './panels/task-list.ts';
import { NON_TERMINAL_STATUSES, TERMINAL_STATUSES } from './vocabulary.ts';

/** Rows per page of the Recent section and of a filtered list. A constant, not a setting. */
export const RECENT_PAGE_SIZE = 50;

/** The status filter for each section, as GET /tasks takes it (comma-separated). */
export const OPEN_STATUSES = NON_TERMINAL_STATUSES.join(',');
export const FINISHED_STATUSES = TERMINAL_STATUSES.join(',');

/** How many pages `count` records fill. Never less than 1: an empty list is one empty page. */
export function pageCount(count: number, size: number = RECENT_PAGE_SIZE): number {
  if (!Number.isFinite(count) || count <= 0) return 1;
  return Math.ceil(count / size);
}

/** `page` (0-based) brought inside 0 .. pageCount-1. A list that shrank lands on its last page. */
export function clampPage(page: number, count: number, size: number = RECENT_PAGE_SIZE): number {
  if (!Number.isInteger(page) || page < 0) return 0;
  return Math.min(page, pageCount(count, size) - 1);
}

/** The `offset` for a 0-based page. */
export function pageOffset(page: number, size: number = RECENT_PAGE_SIZE): number {
  return Math.max(0, Math.trunc(page)) * size;
}

/** The query parameters GET /tasks filters on server-side, from the UI's filter state. */
export function serverFilters(f: TaskFilters): { agent?: string; status?: string; type?: string } {
  const out: { agent?: string; status?: string; type?: string } = {};
  if (f.agent) out.agent = f.agent;
  if (f.status) out.status = f.status;
  if (f.taskType) out.type = f.taskType;
  return out;
}

/** True when the list is one flat filtered list rather than Open + Recent. */
export function isFlatList(f: TaskFilters): boolean {
  return Object.keys(serverFilters(f)).length > 0;
}

/** The GET /tasks parameters for one list read, as tasksQuery() takes them. */
export type ListParams = Record<string, string | number | undefined>;

/**
 * Which list reads to make, for these filters, the "Show finished" checkbox and a 0-based
 * page. `readOpen`: read the Open section. `page`: the paged read (Recent, or the flat
 * list), or null for none, in which case the Recent section isn't shown.
 *
 *   unfiltered, finished off   Open only
 *   unfiltered, finished on    Open + Recent (terminal statuses, paged)
 *   flat, finished off         the flat page, with status=<open statuses>
 *   flat, finished on          the flat page, no status parameter
 *   a status filter set        the flat page under that status, whatever the checkbox says
 *
 * The mode filter never reaches the query (see serverFilters).
 */
export function listQuery(
  f: TaskFilters,
  showFinished: boolean,
  page: number,
): { readOpen: boolean; page: ListParams | null } {
  const paging = { limit: RECENT_PAGE_SIZE, offset: pageOffset(page) };
  if (!isFlatList(f)) {
    return {
      readOpen: true,
      page: showFinished ? { status: FINISHED_STATUSES, ...paging } : null,
    };
  }
  const server = serverFilters(f);
  // An explicit status filter is a request for exactly those records.
  const status = server.status ?? (showFinished ? undefined : OPEN_STATUSES);
  return { readOpen: false, page: { ...server, ...(status ? { status } : {}), ...paging } };
}

/**
 * The header's count, which says when finished tasks are hidden: with the checkbox off, a
 * failed task that wasn't dead-lettered appears nowhere in the tab, and a bare "N open" or
 * "N matching" didn't say that anything was left out.
 *
 *   unfiltered, Recent read      N open, M finished
 *   unfiltered, finished off     N open · finished hidden
 *   flat, finished off           M open matching · finished hidden
 *   flat, finished on, or a status filter set   M matching
 */
export function listCountLabel(
  f: TaskFilters,
  showFinished: boolean,
  openCount: number,
  pageTotal: number,
  pageRead: boolean,
): string {
  const hidden = !showFinished && !showFinishedOverridden(f);
  if (isFlatList(f)) return hidden ? `${pageTotal} open matching · finished hidden` : `${pageTotal} matching`;
  if (pageRead) return `${openCount} open, ${pageTotal} finished`;
  return hidden ? `${openCount} open · finished hidden` : `${openCount} open`;
}

/** True when the checkbox has no effect: an explicit status filter decides what is read. */
export function showFinishedOverridden(f: TaskFilters): boolean {
  return f.status !== '';
}

/**
 * True when `result` is an old task-queue-mcp refusing `offset` as an unknown parameter.
 *
 * Matched narrowly, on a 400 whose error names `offset` among unknown parameters, so a 400
 * for anything else (a bad status, a bad limit) is never retried without its offset and
 * passed off as page 1.
 */
export function offsetUnsupported(result: ControlApiResult): boolean {
  if (result.status !== 400) return false;
  const error = (result.data as { error?: unknown } | null)?.error;
  return typeof error === 'string'
    && /unknown query parameter/.test(error)
    && /['"]offset['"]/.test(error);
}

/**
 * Read one page, falling back to page 1 on a server that predates `offset`.
 *
 * `get` takes a GET /tasks route (see control-api.ts tasksQuery). When `offset` is set and
 * the server refuses it, the read is retried ONCE without `offset`, and the result says so:
 * the caller shows page 1 and a notice, never a later page's number over page 1's rows.
 */
export async function readPage(
  get: (params: Record<string, string | number | undefined>) => Promise<ControlApiResult>,
  params: Record<string, string | number | undefined>,
): Promise<{ result: ControlApiResult; offsetUnsupported: boolean }> {
  const first = await get(params);
  if (params.offset === undefined || !offsetUnsupported(first)) {
    return { result: first, offsetUnsupported: false };
  }
  const { offset: _dropped, ...withoutOffset } = params;
  return { result: await get(withoutOffset), offsetUnsupported: true };
}

/**
 * An integer query parameter for the plugin's own /tasks route: undefined when absent,
 * null when present but not a plain integer in [min, max]. Refused, not clamped, like the
 * API it fronts.
 */
export function queryInt(raw: string | null, min: number, max: number): number | undefined | null {
  if (raw === null) return undefined;
  if (!/^\d{1,16}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}
