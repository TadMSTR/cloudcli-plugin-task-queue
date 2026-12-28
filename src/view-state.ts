// The Task Queue tab's view, kept across tab switches (Phase 3, task-queue-plugin-qol-2026-12).
//
// WHY
//
// CloudCLI unmounts a plugin tab when the operator switches to a chat
// (PluginTabContent.tsx calls unmount() in its effect cleanup), and every piece of view state
// lived in the AppState object mount() builds. So every switch back reset the tab: the open
// task closed, the filters cleared, the list scrolled to the top. Keeping the tab mounted
// while hidden would be one more patch to carry on the claudecodeui fork through every
// upstream sync, so the plugin keeps its own view instead.
//
// WHERE
//
// sessionStorage: per browser tab, gone when the tab closes, which is the lifetime a view
// should have. The plugin renders into a div in CloudCLI's own document, not an iframe, so it
// has the page's storage.
//
// TRUST
//
// What comes back is input, not state: any script on the page can write this key. Every
// field is validated on the way in and dropped to its default, field by field, if it fails.
// Only ids are restored, never content: a restored selection is re-read through the normal
// API path, so nothing rendered ever comes from storage.

import { VALID_STATUSES, VALID_TASK_TYPES, VALID_WORKFLOW_MODES } from './vocabulary.ts';
import type { TaskFilters } from './panels/task-list.ts';
import { MAX_SEEN_AGENTS, isAgentName, rememberAgents } from './agent-options.ts';

export const VIEW_STATE_KEY = 'cloudcli-plugin-task-queue:view:v1';
const VERSION = 1;

/** The task and run id shape the backend routes accept (server.ts VALID_ID). */
const VALID_ID = /^[a-zA-Z0-9_-]{1,128}$/;
/** Far beyond any real page or scroll offset; a bound, so a stored value cannot be absurd. */
const MAX_PAGE = 100_000;
const MAX_SCROLL = 10_000_000;

export interface ViewState {
  selectedTaskId: string | null;
  selectedRunId: string | null;
  filters: TaskFilters;
  runAgentFilter: string;
  /** 0-based page of the Recent section, or of the flat list when a filter is set. */
  page: number;
  /** Scroll offset of the tab's scroll container, per view. */
  scroll: { list: number; detail: number };
  deadLettersExpanded: boolean;
  /**
   * Every agent a load has shown, for the Agent dropdown (agent-options.ts). Added in
   * 0.15.1 without a VERSION bump: the parser reads field by field, so a 0.15.0 view
   * parses with this empty.
   */
  seenAgents: string[];
  /**
   * Whether the list reads and shows finished (terminal) tasks. Off by default: most of the
   * queue is completed records nobody needs to see routinely (#1897 (id 1980)). Added in
   * 0.16.0 without a VERSION bump, like seenAgents: a 0.15.x view parses with this off.
   */
  showFinished: boolean;
}

export function defaultViewState(): ViewState {
  return {
    selectedTaskId: null,
    selectedRunId: null,
    filters: { agent: '', status: '', taskType: '', mode: '' },
    runAgentFilter: '',
    page: 0,
    scroll: { list: 0, detail: 0 },
    deadLettersExpanded: false,
    seenAgents: [],
    showFinished: false,
  };
}

/**
 * The view the Reset button returns to: the default view, except for what is knowledge or
 * preference rather than view. `seenAgents` keeps the Agent dropdown full (clearing it
 * would bring back #1889 (id 1972) for the rest of the tab's session), and
 * `deadLettersExpanded` is a section preference, not a filter.
 */
export function resetViewState(current: ViewState): ViewState {
  return {
    ...defaultViewState(),
    seenAgents: [...current.seenAgents],
    deadLettersExpanded: current.deadLettersExpanded,
  };
}

/** True when Reset would change nothing, so the button can be disabled. */
export function isResetState(current: ViewState): boolean {
  return serialiseViewState(current) === serialiseViewState(resetViewState(current));
}

function id(v: unknown): string | null {
  return typeof v === 'string' && VALID_ID.test(v) ? v : null;
}

function oneOf(v: unknown, allowed: readonly string[]): string {
  return typeof v === 'string' && allowed.includes(v) ? v : '';
}

function agent(v: unknown): string {
  return isAgentName(v) ? v : '';
}

/** An array of agent names; bad entries are dropped and the rest capped. Anything else is []. */
function agents(v: unknown): string[] {
  return Array.isArray(v) ? rememberAgents([], v.slice(0, MAX_SEEN_AGENTS * 4)) : [];
}

function count(v: unknown, max: number): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : 0;
}

function offset(v: unknown): number {
  // Scroll offsets can be fractional on a zoomed page; kept, but bounded and finite.
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_SCROLL ? v : 0;
}

/**
 * The stored view, validated field by field. Anything absent, unparseable, of another
 * version or of the wrong shape comes back as the default for that field (or all of them).
 */
export function parseViewState(raw: string | null): ViewState {
  const out = defaultViewState();
  if (raw === null) return out;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return out;
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return out;
  const r = v as Record<string, unknown>;
  // A different version is a different shape: ignore it whole rather than half-read it.
  if (r.v !== VERSION) return out;

  out.selectedTaskId = id(r.selectedTaskId);
  out.selectedRunId = id(r.selectedRunId);
  const f = (r.filters !== null && typeof r.filters === 'object' ? r.filters : {}) as Record<string, unknown>;
  out.filters = {
    agent: agent(f.agent),
    status: oneOf(f.status, VALID_STATUSES),
    taskType: oneOf(f.taskType, VALID_TASK_TYPES),
    mode: oneOf(f.mode, VALID_WORKFLOW_MODES),
  };
  out.runAgentFilter = agent(r.runAgentFilter);
  out.page = count(r.page, MAX_PAGE);
  const s = (r.scroll !== null && typeof r.scroll === 'object' ? r.scroll : {}) as Record<string, unknown>;
  out.scroll = { list: offset(s.list), detail: offset(s.detail) };
  out.deadLettersExpanded = r.deadLettersExpanded === true;
  out.seenAgents = agents(r.seenAgents);
  out.showFinished = r.showFinished === true;
  return out;
}

export function serialiseViewState(state: ViewState): string {
  return JSON.stringify({
    v: VERSION,
    selectedTaskId: state.selectedTaskId,
    selectedRunId: state.selectedRunId,
    filters: state.filters,
    runAgentFilter: state.runAgentFilter,
    page: state.page,
    scroll: state.scroll,
    deadLettersExpanded: state.deadLettersExpanded,
    seenAgents: state.seenAgents,
    showFinished: state.showFinished,
  });
}

/** The two Storage methods this uses, so tests can pass a stub. */
export type ViewStorage = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * The page's sessionStorage, or null. Reading the property itself can throw (storage
 * disabled, a sandboxed frame), so this is the only place that touches it.
 */
export function sessionStore(): ViewStorage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** The stored view, or the defaults. Never throws: storage trouble means today's behaviour. */
export function loadViewState(store: ViewStorage | null): ViewState {
  if (!store) return defaultViewState();
  try {
    return parseViewState(store.getItem(VIEW_STATE_KEY));
  } catch {
    return defaultViewState();
  }
}

/** Store the view. Never throws: a full or refused store loses the view, not the tab. */
export function saveViewState(store: ViewStorage | null, state: ViewState): void {
  if (!store) return;
  try {
    store.setItem(VIEW_STATE_KEY, serialiseViewState(state));
  } catch {
    /* quota or a refused store — the next save tries again */
  }
}
