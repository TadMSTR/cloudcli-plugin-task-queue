import type { PluginAPI, PluginContext, Task, ThemeColors, HeadlessRun, HeadlessRunDetail, DeadLetter } from './types.ts';
import { themeColors, injectGlobalStyles, MONO, escHtml } from './panels/styles.ts';
import { renderTaskList, type TaskFilters } from './panels/task-list.ts';
import { renderTaskDetail } from './panels/task-detail.ts';
import { renderHeadlessRuns } from './panels/headless-runs.ts';
import { renderDeadLetters } from './panels/dead-letters.ts';
import { createWsClient, WsClient } from './panels/ws-client.ts';
import { Latest, refreshScope, watcherScope, type RefreshTrigger } from './refresh-rules.ts';
import { startPrompt } from './start-prompt.ts';
import { tasksQuery } from './control-api.ts';
import {
  OPEN_STATUSES,
  clampPage,
  isFlatList,
  listCountLabel,
  listQuery,
  pageCount,
  serverFilters,
  showFinishedOverridden,
} from './paging.ts';
import {
  isResetState,
  loadViewState,
  resetViewState,
  saveViewState,
  sessionStore,
  type ViewState,
} from './view-state.ts';
import { parseRoster, rememberAgents } from './agent-options.ts';

// ── State ──────────────────────────────────────────────────────────────

/** A list read's answer, from the plugin backend's /tasks route. */
interface TaskPage {
  tasks?: Task[];
  count?: number;
  truncated?: boolean;
  offsetUnsupported?: boolean;
}

interface AppState {
  /** Every non-terminal task (the Open section), or empty under a server-side filter. */
  openTasks: Task[];
  /** The open read hit the API's page ceiling. Rendered, never hidden. */
  openTruncated: boolean;
  /**
   * Whether the last list load made a paged read. False only for the unfiltered list with
   * "Show finished" off, which reads the Open section alone and shows no Recent section.
   */
  pageRead: boolean;
  /** One page: of the Recent section, or of the flat filtered list. See paging.ts. */
  pageTasks: Task[];
  /** How many records the paged query matched in all. */
  pageTotal: number;
  /** 0-based page number. Kept in the saved view. */
  page: number;
  /** The API predates `offset`, so the page is page 1 whatever was asked for. */
  offsetUnsupported: boolean;
  selectedTaskId: string | null;
  selectedTask: Task | null;
  contextPreviews: Map<string, string>;
  loading: boolean;
  error: string | null;
  wsConnected: boolean;
  filters: TaskFilters;
  headlessRuns: HeadlessRun[];
  selectedRunId: string | null;
  selectedRun: HeadlessRunDetail | null;
  runAgentFilter: string;
  deadLetters: DeadLetter[];
  deadLettersTruncated: boolean;
  /** Collapsed by default — the healthy count is zero. */
  deadLettersExpanded: boolean;
  /** The scroll container's offset per view, kept across tab switches (view-state.ts). */
  scroll: { list: number; detail: number };
  /** Agent names from the launch policy, read once per mount. [] until then, or on failure. */
  roster: string[];
  /** Every agent a load has shown, kept in the saved view (agent-options.ts). */
  seenAgents: string[];
  /** Read and show finished tasks. Off by default, kept in the saved view (paging.ts listQuery). */
  showFinished: boolean;
}

type View = 'list' | 'detail';

// ── Mount ──────────────────────────────────────────────────────────────

export function mount(container: HTMLElement, api: PluginAPI): void {
  injectGlobalStyles();

  // The view this tab had before CloudCLI unmounted it, if the browser tab kept one. Ids and
  // settings only: a restored selection is re-read through the API below, never rendered
  // from storage. See view-state.ts.
  const store = sessionStore();
  const saved = loadViewState(store);

  const state: AppState = {
    openTasks: [],
    openTruncated: false,
    pageRead: false,
    pageTasks: [],
    pageTotal: 0,
    page: saved.page,
    offsetUnsupported: false,
    selectedTaskId: null,
    selectedTask: null,
    contextPreviews: new Map(),
    loading: true,
    error: null,
    wsConnected: false,
    filters: saved.filters,
    headlessRuns: [],
    selectedRunId: null,
    selectedRun: null,
    runAgentFilter: saved.runAgentFilter,
    deadLetters: [],
    deadLettersTruncated: false,
    deadLettersExpanded: saved.deadLettersExpanded,
    scroll: { ...saved.scroll },
    roster: [],
    seenAgents: saved.seenAgents,
    showFinished: saved.showFinished,
  };

  function viewState(): ViewState {
    return {
      selectedTaskId: state.selectedTaskId,
      selectedRunId: state.selectedRunId,
      filters: state.filters,
      runAgentFilter: state.runAgentFilter,
      page: state.page,
      scroll: state.scroll,
      deadLettersExpanded: state.deadLettersExpanded,
      seenAgents: state.seenAgents,
      showFinished: state.showFinished,
    };
  }

  // Set at unmount. A late read, or a run-detail load, must not render or save into a tab
  // CloudCLI has already torn down (CodeRabbit CR-02).
  let disposed = false;

  function saveView(): void {
    if (disposed) return;
    saveViewState(store, viewState());
  }

  let wsClient: WsClient | null = null;
  let unsubCtx: (() => void) | null = null;

  // Header badge nodes, re-seated by renderHeader on every render. Mutated in place by
  // updateConnectionBadge so a connection change costs two property writes, not a repaint.
  let wsDotEl: HTMLElement | null = null;
  let wsLabelEl: HTMLElement | null = null;

  function updateConnectionBadge(): void {
    if (!wsDotEl || !wsLabelEl) return;
    const c = themeColors(api.context.theme === 'dark');
    wsDotEl.style.background = state.wsConnected ? c.ok : c.muted;
    wsDotEl.className = state.wsConnected ? 'tq-live' : '';
    wsLabelEl.textContent = state.wsConnected ? 'live' : 'disconnected';
  }

  const root = document.createElement('div');
  Object.assign(root.style, {
    height: '100%',
    overflowY: 'auto',
    boxSizing: 'border-box',
    padding: '24px',
    fontFamily: MONO,
  });
  container.appendChild(root);

  // Debounce WS-triggered refreshes. `eventAt` is when the latest watcher event arrived.
  // The coverage check runs when the timer fires rather than on arrival, so a refresh
  // still in flight when the event came in has had time to succeed or fail.
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  function debouncedRefresh(eventAt: number, delayMs = 2000): void {
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      // A read is skipped when a load already made it after the change this event reports,
      // usually this tab's own button a second earlier. The list and the secondary reads
      // are judged apart, since a list-only load covers only the list. See watcherScope.
      load(watcherScope(lastGoodLoadStartedAt, lastGoodSecondaryStartedAt, eventAt));
    }, delayMs);
  }

  // ── Data loading ──────────────────────────────────────────────────

  // A list load applies its results only if no newer one has started since: reads run in
  // parallel, so an older load can resolve after a newer one, and must not put the older
  // list back on screen.
  const listLoads = new Latest();
  // The same rule for headless runs and dead letters, on its own instance: a list-only
  // load must not cancel a secondary read still in flight, and a slow secondary read from
  // an earlier refresh must not overwrite a newer one.
  const secondaryLoads = new Latest();
  // And for a run's detail, as detailLoads is for a task's: with the selection check after
  // the await, a slow read for run A never shows under run B, or after Back or Reset.
  const runLoads = new Latest();
  // When the latest loadList() whose reads SUCCEEDED started, on the monotonic clock.
  // A failed load covers nothing: its error stays on screen until something re-reads.
  let lastGoodLoadStartedAt = -Infinity;
  // The same for loadSecondary(), when both of its reads succeeded. Kept apart from the
  // list's mark since 0.16.0: a list-only load (a filter change) says nothing about whether
  // headless runs or dead letters are current, so it must not let a watcher event skip them.
  let lastGoodSecondaryStartedAt = -Infinity;
  // The page the rows on screen belong to. A page read that fails keeps those rows, so the
  // page number goes back to theirs rather than labelling them with the page that failed
  // (CodeRabbit CR-03). It starts at the restored page, so a failed first read keeps it.
  let shownPage = state.page;

  /** A GET for the backend's /tasks route, as api.rpc takes it (no leading slash). */
  function tasksRoute(params: Record<string, string | number | undefined>): string {
    return tasksQuery(params).slice(1);
  }

  /**
   * Every triggered load goes through here, so refreshScope() decides which reads a trigger
   * makes: a change of view (filter, page, the checkbox, Reset) re-reads the list only;
   * anything that can mean the queue changed re-reads everything. A watcher event is the one
   * exception: debouncedRefresh() calls load() with watcherScope()'s answer, which can narrow
   * refreshScope('watcher') to the reads a recent load didn't already cover.
   */
  function refresh(trigger: RefreshTrigger): Promise<void> {
    return load(refreshScope(trigger));
  }

  /** The reads for one scope: refreshScope() picks it for a trigger, watcherScope() for an event. */
  function load(scope: 'none' | 'list' | 'secondary' | 'all'): Promise<void> {
    switch (scope) {
      case 'none':
        return Promise.resolve();
      case 'list':
        return loadList();
      case 'secondary':
        return loadSecondary();
      case 'all':
        return Promise.all([loadList(), loadSecondary()]).then(() => undefined);
    }
  }

  /** The task list: Open, and a page of Recent or of the flat list (paging.ts listQuery). */
  async function loadList(): Promise<void> {
    const isLatest = listLoads.begin();
    const startedAt = performance.now();
    const requestedPage = state.page;
    const q = listQuery(state.filters, state.showFinished, requestedPage);
    const [open, paged] = await Promise.allSettled([
      q.readOpen ? api.rpc('GET', tasksRoute({ status: OPEN_STATUSES })) as Promise<TaskPage> : Promise.resolve(null),
      q.page ? api.rpc('GET', tasksRoute(q.page)) as Promise<TaskPage> : Promise.resolve(null),
    ]);
    if (!isLatest()) return;

    if (open.status === 'fulfilled' && paged.status === 'fulfilled') {
      state.openTasks = open.value?.tasks ?? [];
      state.openTruncated = open.value?.truncated === true;
      state.pageRead = q.page !== null;
      state.pageTasks = paged.value?.tasks ?? [];
      state.pageTotal = paged.value?.count ?? state.pageTasks.length;
      state.offsetUnsupported = paged.value?.offsetUnsupported === true;
      state.seenAgents = rememberAgents(
        state.seenAgents,
        [...state.openTasks, ...state.pageTasks].map(t => t.target_agent),
      );
      state.error = null;
      lastGoodLoadStartedAt = Math.max(lastGoodLoadStartedAt, startedAt);
      if (state.offsetUnsupported || !state.pageRead) {
        // Old server: the rows are page 1, whatever was asked for. Say so rather than label
        // them page N. No page read: there is no page to be on.
        state.page = 0;
      } else {
        // A list that shrank under the page (or a stale saved page) moves to its last page.
        const fitted = clampPage(requestedPage, state.pageTotal);
        if (fitted !== requestedPage) {
          state.page = fitted;
          loadList();
          return;
        }
      }
      shownPage = state.page;
    } else {
      const failed = [open, paged].find((r): r is PromiseRejectedResult => r.status === 'rejected');
      state.error = (failed?.reason as Error).message;
      state.page = shownPage;
    }
    state.loading = false;
    render(api.context);
  }

  /** Headless runs and dead letters. Neither depends on the list's filters, page or checkbox. */
  async function loadSecondary(): Promise<void> {
    const isLatest = secondaryLoads.begin();
    const startedAt = performance.now();
    const [runs, dead] = await Promise.allSettled([
      // Loaded UNFILTERED. The agent filter is applied for display in the panel, so it
      // costs no round trip and — more importantly — runForTask() can still find a task's
      // run while the section is filtered to a different agent. The route's ?agent=
      // parameter still exists for direct API use.
      api.rpc('GET', 'headless-runs') as Promise<{ runs: HeadlessRun[] }>,
      // Loaded on every full refresh, not only when the section is expanded: the collapsed
      // heading shows the count, and a count that only appears after the operator opens
      // the section is a count nobody sees. That is the failure mode this whole surface
      // exists to end.
      api.rpc('GET', 'dead-letters') as Promise<{ deadLetters: DeadLetter[]; truncated?: boolean }>,
    ]);
    if (!isLatest()) return;
    if (runs.status === 'fulfilled' && dead.status === 'fulfilled') {
      lastGoodSecondaryStartedAt = Math.max(lastGoodSecondaryStartedAt, startedAt);
    }
    // Runs refresh with the queue (the first load, the button, an action, a watcher event)
    // rather than on their own timer, and not on a list-only view change. There is nothing to stream: `claude -p` writes its final message on exit, so a run
    // only ever changes once, and this surface is opened deliberately.
    // A failure in either read must not blank the task list.
    state.headlessRuns = runs.status === 'fulfilled' ? runs.value.runs ?? [] : [];
    if (dead.status === 'fulfilled') {
      state.deadLetters = dead.value.deadLetters ?? [];
      state.deadLettersTruncated = dead.value.truncated === true;
    } else {
      state.deadLetters = [];
      state.deadLettersTruncated = false;
    }
    // Before the first list load, the tab shows Loading... and this render keeps it so.
    render(api.context);
  }

  /** Reset: back to the start view, keeping seenAgents and the dead-letters preference. */
  function handleReset(): void {
    const r = resetViewState(viewState());
    state.selectedTaskId = r.selectedTaskId;
    state.selectedTask = null;
    state.contextPreviews = new Map();
    state.selectedRunId = r.selectedRunId;
    state.selectedRun = null;
    state.filters = r.filters;
    state.runAgentFilter = r.runAgentFilter;
    state.page = r.page;
    state.showFinished = r.showFinished;
    state.scroll = { ...r.scroll };
    // The list, at its top. render() keeps the offset root shows for the same view, so
    // move root first; captureScroll() then records 0.
    root.scrollTop = 0;
    refresh('reset');
    render(api.context);
  }

  /**
   * Whether Reset would change anything the operator can see. The detail view's scroll is
   * left out: it isn't on screen in the list, and a button enabled for it would be enabled
   * for no visible reason.
   */
  function resetDisabled(): boolean {
    return isResetState({ ...viewState(), scroll: { list: state.scroll.list, detail: 0 } });
  }

  /** The list's Reset button, brought up to date after a scroll (which doesn't render). */
  function syncResetButton(): void {
    const btn = root.querySelector<HTMLButtonElement>('#tq-reset');
    if (btn) btn.disabled = resetDisabled();
  }

  /**
   * The launch roster, once per mount: the backend loads the policy once at start, so it
   * can't change without a cloudcli restart. A failed read leaves it empty, with no error
   * shown; the dropdown falls back to the seen and loaded agents.
   */
  async function loadRoster(): Promise<void> {
    let roster: string[];
    try {
      roster = parseRoster(await api.rpc('GET', 'agents'));
    } catch {
      return;
    }
    if (disposed) return;
    state.roster = roster;
    // Only the list shows the dropdown. A detail view is left alone: a rebuild there would
    // drop anything the operator is typing.
    if (!state.loading && currentView() === 'list') render(api.context);
  }

  /** `restoring`: a run from the saved view. One that is gone closes quietly. */
  async function loadRunDetail(id: string, restoring = false): Promise<void> {
    const isLatest = runLoads.begin();
    let run: HeadlessRunDetail;
    try {
      run = await api.rpc('GET', `headless-runs/${id}`) as HeadlessRunDetail;
    } catch (err) {
      // A late failure for a run nobody has selected any more puts no error on screen.
      if (!isLatest() || state.selectedRunId !== id) return;
      state.selectedRunId = null;
      state.selectedRun = null;
      if (!restoring) state.error = (err as Error).message;
      render(api.context);
      return;
    }
    // Opened another run, or went Back or Reset, while this read was in flight.
    if (!isLatest() || state.selectedRunId !== id) return;
    state.selectedRun = run;
    if (!restoring) state.error = null;
    render(api.context);
  }

  function openRun(id: string): void {
    state.selectedRunId = id;
    state.selectedRun = null;
    state.selectedTaskId = null;
    state.selectedTask = null;
    render(api.context);
    loadRunDetail(id);
  }

  async function handleCopyCommand(text: string, copied = 'Command copied'): Promise<void> {
    try {
      // navigator.clipboard is undefined outside a secure context, which throws here too.
      await navigator.clipboard.writeText(text);
      showToast(copied);
    } catch {
      // Clipboard access can be refused (insecure context, permissions). Never report a
      // copy that did not happen: put the text in front of the operator, selected, so a
      // Ctrl+C finishes the job.
      showCopyFallback(text);
    }
  }

  /** Copy start prompt: the interactive Start. Paste it into a chat with the agent. */
  async function handleCopyPrompt(taskId: string): Promise<void> {
    let prompt: string;
    try {
      prompt = startPrompt(taskId);
    } catch {
      // Not the id shape the routes accept: copy nothing (audit F-03).
      state.error = 'Not copied: this task\'s id is not a valid task id';
      render(api.context);
      return;
    }
    await handleCopyCommand(prompt, 'Start prompt copied — paste it into a chat with the agent');
  }

  // The copy fallback lives on document.body, outside root, so unmount's innerHTML reset
  // doesn't reach it. One at a time, and removed at cleanup (CodeRabbit CR-01).
  let copyFallback: HTMLElement | null = null;

  /** A read-only, pre-selected text field over the panel, for when the clipboard refuses. */
  function showCopyFallback(text: string): void {
    copyFallback?.remove();
    const c = themeColors(api.context.theme === 'dark');
    const box = document.createElement('div');
    copyFallback = box;
    Object.assign(box.style, {
      position: 'fixed', bottom: '20px', right: '20px', width: 'min(520px, calc(100vw - 40px))',
      background: c.surface, color: c.text, border: `1px solid ${c.warn}`, borderRadius: '4px',
      padding: '10px 12px', fontSize: '12px', fontFamily: MONO, zIndex: '9999',
      boxSizing: 'border-box',
    });
    const label = document.createElement('div');
    label.style.cssText = `color:${c.warn};margin-bottom:6px;`;
    label.textContent = 'Copy failed — the text is selected below; press Ctrl+C (Cmd+C)';
    const field = document.createElement('textarea');
    field.readOnly = true;
    field.value = text;
    field.rows = 4;
    field.style.cssText = `width:100%;box-sizing:border-box;background:${c.bg};color:${c.text};`
      + `border:1px solid ${c.border};border-radius:3px;font-family:${MONO};font-size:11px;resize:vertical;`;
    const close = document.createElement('button');
    close.textContent = 'Close';
    close.style.cssText = `margin-top:6px;background:transparent;color:${c.muted};border:1px solid ${c.border};`
      + `border-radius:3px;padding:2px 8px;font-size:11px;font-family:${MONO};cursor:pointer;`;
    close.addEventListener('click', () => {
      box.remove();
      if (copyFallback === box) copyFallback = null;
    });
    box.append(label, field, close);
    document.body.appendChild(box);
    field.focus();
    field.select();
  }

  // Same rule as listLoads, for the detail view. A detail read also loses to a change of
  // selection: the operator has moved on, and the answer is for a task not on screen.
  const detailLoads = new Latest();

  /**
   * `restoring`: a task from the saved view. One that no longer exists (archived, or the
   * stored id was never real) returns to the list with no error: the operator did not ask
   * for it in this session, so a failure to show it is not news.
   */
  async function loadTaskDetail(taskId: string, restoring = false): Promise<void> {
    const isLatest = detailLoads.begin();
    const current = (): boolean => isLatest() && state.selectedTaskId === taskId;
    try {
      const res = await api.rpc('GET', `tasks/${taskId}`) as { task: Task; previews: Record<string, string | null> };
      if (!current()) return;
      state.selectedTask = res.task;
      state.contextPreviews = new Map();
      if (res.previews) {
        for (const [k, v] of Object.entries(res.previews)) {
          if (v) state.contextPreviews.set(k, v);
        }
      }
    } catch (err) {
      if (!current()) return;
      if (restoring) {
        state.selectedTaskId = null;
        state.selectedTask = null;
      } else {
        state.error = (err as Error).message;
      }
    }
    render(api.context);
  }

  // Task ids with a mutation or Start on the wire. A second click on the same task before
  // the first returns is dropped, before any confirm() or prompt(). This is what keeps the
  // plugin from ever sending a duplicate mutation: part 1's audit accepted an unpark race
  // (F-01) on the premise that clients do not, since two concurrent unparks can both write
  // a history entry. Reads run in parallel; mutations never do, per task.
  const pendingActions = new Set<string>();

  /**
   * One button press: the mutation, awaited alone, then the list and (if this task is
   * open) its detail, read in parallel. The backend invalidates its shared list before the
   * mutation's response, so the refresh reads the new state.
   */
  async function mutateThenRefresh(
    taskId: string,
    request: () => Promise<unknown>,
    toast: string | null,
  ): Promise<void> {
    if (pendingActions.has(taskId)) return;
    pendingActions.add(taskId);
    try {
      await request();
    } catch (err) {
      state.error = (err as Error).message;
      render(api.context);
      return;
    } finally {
      pendingActions.delete(taskId);
    }
    state.error = null;
    if (toast) showToast(toast);
    await Promise.all([
      refresh('mutation'),
      state.selectedTaskId === taskId ? loadTaskDetail(taskId) : undefined,
    ]);
  }

  async function handleApprove(taskId: string): Promise<void> {
    await mutateThenRefresh(taskId, () => api.rpc('POST', `tasks/${taskId}/approve`), null);
  }

  async function handleStart(taskId: string, agent: string): Promise<void> {
    // Guarded like a mutation: a double click here would launch two sessions.
    if (pendingActions.has(taskId)) return;
    // The operator-side control on an unattended launch. The session runs with permission
    // checks bypassed, exactly as a dispatcher launch does (the managed settings' deny rules
    // still apply). Name the agent so the click is a decision about who runs.
    if (!confirm(
      `Start a headless session for ${agent || 'this task\'s agent'}?\n\n`
      + 'It runs in the background, unattended, with permission checks bypassed, exactly as '
      + 'a dispatcher launch does. Nobody is there to answer its questions.\n\n'
      + 'To work the task in a chat you can watch, use Copy start prompt instead.',
    )) return;
    // Through mutateThenRefresh, so the list, the detail and the run link are re-read after
    // a launch: the task stays `approved`, and a stale view invited a second Start (audit
    // F-01). The backend now refuses that one too, while the first session's pid is alive.
    await mutateThenRefresh(
      taskId,
      () => api.rpc('POST', `tasks/${taskId}/start`, { mode: 'auto' }),
      `Headless session launched for ${agent || 'the task\'s agent'}`,
    );
  }

  async function handleCancel(taskId: string): Promise<void> {
    if (pendingActions.has(taskId)) return;
    if (!confirm('Cancel this task? It becomes a terminal record — recoverable as a record, never deleted.')) return;
    await mutateThenRefresh(
      taskId,
      () => api.rpc('POST', `tasks/${taskId}/cancel`, { note: 'Cancelled via CloudCLI' }),
      'Task cancelled',
    );
  }

  async function handlePark(taskId: string): Promise<void> {
    if (pendingActions.has(taskId)) return;
    if (!confirm("Park this task? It stays in the list, marked parked, and won't be picked up until you unpark it.")) return;
    // The task stays visible — no need to leave the detail view.
    await mutateThenRefresh(
      taskId,
      () => api.rpc('POST', `tasks/${taskId}/park`, { note: 'Parked via CloudCLI' }),
      'Task parked',
    );
  }

  async function handleUnpark(taskId: string): Promise<void> {
    await mutateThenRefresh(
      taskId,
      () => api.rpc('POST', `tasks/${taskId}/unpark`, { note: 'Unparked via CloudCLI' }),
      'Task unparked',
    );
  }

  async function handleAmend(taskId: string): Promise<void> {
    if (pendingActions.has(taskId)) return;
    const amendment = prompt(
      'Append an amendment. The original description is never rewritten — this is added ' +
      'below it.\n\nIf a task needs more than one or two amendments, cancel and re-queue instead.',
    );
    if (!amendment || !amendment.trim()) return;
    await mutateThenRefresh(
      taskId,
      () => api.rpc('POST', `tasks/${taskId}/amend`, { amendment, reason: 'Amended via CloudCLI' }),
      'Amendment appended',
    );
  }

  async function handleRequeue(taskId: string, summary: string): Promise<void> {
    if (pendingActions.has(taskId)) return;
    // Confirmed, because it puts work back in front of an agent. The caveat is in the
    // prompt rather than only in the docs: requeueing does not fix why the task was
    // dropped, and all seventeen of the records this shipped against would dead-letter
    // again for the same reason (vikunja#63/#169).
    if (!confirm(
      `Requeue "${summary}"?\n\nIt returns to the queue at submitted with its retry count `
      + 'reset. This does NOT fix why it was dropped — if the cause is still live it will '
      + 'be dead-lettered again.',
    )) return;
    await mutateThenRefresh(
      taskId,
      () => api.rpc('POST', `tasks/${taskId}/requeue`, { note: 'Requeued via CloudCLI' }),
      'Task requeued',
    );
  }

  async function handleSetStatus(taskId: string, status: string): Promise<void> {
    await mutateThenRefresh(
      taskId,
      () => api.rpc('POST', `tasks/${taskId}/status`, {
        status,
        note: 'Status changed via CloudCLI',
        allow_override: true,
      }),
      `Status set to ${status}`,
    );
  }

  function showToast(message: string): void {
    const toast = document.createElement('div');
    const c = themeColors(api.context.theme === 'dark');
    Object.assign(toast.style, {
      position: 'fixed', bottom: '20px', right: '20px',
      background: c.surface, color: c.ok, border: `1px solid ${c.ok}`,
      padding: '8px 16px', borderRadius: '4px', fontSize: '12px',
      fontFamily: MONO, zIndex: '9999',
    });
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
  }

  // ── Render ────────────────────────────────────────────────────────

  // ── Scroll, kept per view ────────────────────────────────────────
  //
  // root is the scroll container for both views, and render() rebuilds its content. The
  // view whose offset root currently shows is `shownView`; null while nothing scrollable
  // is on screen (Loading...). A re-render of the same view keeps the offset it had; a
  // switch of view, or the first render with content after mount, restores that view's
  // saved offset one frame later, once the content has laid out (restoring before the data
  // arrives restores to 0).
  let shownView: View | null = null;
  let restoringScroll = false;
  let scrollSaveTimer: ReturnType<typeof setTimeout> | null = null;

  function currentView(): View {
    return state.selectedTaskId && state.selectedTask ? 'detail' : 'list';
  }

  /** Record root's offset for the view it shows, unless a restore is still pending. */
  function captureScroll(): void {
    if (shownView !== null && !restoringScroll) state.scroll[shownView] = root.scrollTop;
  }

  root.addEventListener('scroll', () => {
    if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => {
      scrollSaveTimer = null;
      captureScroll();
      saveView();
      syncResetButton();
    }, 250);
  });

  function render(ctx: PluginContext): void {
    if (disposed) return;
    const c = themeColors(ctx.theme === 'dark');
    const view = currentView();
    captureScroll();
    const keepTop = view === shownView ? root.scrollTop : null;
    root.style.background = c.bg;
    root.style.color = c.text;
    root.innerHTML = '';
    renderContent(ctx, c);

    // Loading... replaces either view, so neither has an offset worth keeping then.
    const hasContent = !state.loading;
    if (!hasContent) {
      shownView = null;
    } else if (keepTop !== null) {
      // Same view, rebuilt: put it back where it was, synchronously, so no scroll event
      // ever sees the momentary 0.
      root.scrollTop = keepTop;
    } else {
      shownView = view;
      const target = state.scroll[view];
      restoringScroll = true;
      requestAnimationFrame(() => {
        root.scrollTop = target;
        restoringScroll = false;
      });
    }
    saveView();
  }

  function renderContent(ctx: PluginContext, c: ThemeColors): void {
    // Header
    renderHeader(root, c);

    if (state.loading) {
      const loading = document.createElement('div');
      loading.style.cssText = `color:${c.muted};text-align:center;padding:32px;font-size:13px;`;
      loading.textContent = 'Loading...';
      root.appendChild(loading);
      return;
    }

    if (state.error) {
      const err = document.createElement('div');
      err.style.cssText = `color:${c.error};padding:8px 12px;margin-bottom:12px;font-size:12px;background:${c.surface};border:1px solid ${c.error};border-radius:4px;`;
      err.textContent = state.error;
      root.appendChild(err);
    }

    // Detail view or list view
    if (state.selectedTaskId && state.selectedTask) {
      renderTaskDetail(root, {
        task: state.selectedTask,
        contextPreviews: state.contextPreviews,
        colors: c,
        onBack: () => {
          state.selectedTaskId = null;
          state.selectedTask = null;
          state.contextPreviews = new Map();
          render(ctx);
        },
        onApprove: handleApprove,
        onStart: handleStart,
        onCopyPrompt: handleCopyPrompt,
        onCancel: handleCancel,
        onPark: handlePark,
        onUnpark: handleUnpark,
        onAmend: handleAmend,
        onSetStatus: handleSetStatus,
        onOpenRun: runForTask(state.selectedTask.id)
          ? () => openRun(runForTask(state.selectedTask!.id)!.id)
          : undefined,
      });
    } else {
      const listContainer = document.createElement('div');
      root.appendChild(listContainer);

      const flat = isFlatList(state.filters);
      renderTaskList(listContainer, {
        colors: c,
        open: flat ? null : state.openTasks,
        openTruncated: state.openTruncated,
        pageRead: state.pageRead,
        page: state.pageTasks,
        pageTotal: state.pageTotal,
        pageIndex: state.page,
        pages: pageCount(state.pageTotal),
        offsetUnsupported: state.offsetUnsupported,
        onPage: (page) => {
          state.page = clampPage(page, state.pageTotal);
          refresh('page');
        },
        filters: state.filters,
        roster: state.roster,
        seenAgents: state.seenAgents,
        onFilterChange: (f) => {
          const requery = JSON.stringify(serverFilters(f)) !== JSON.stringify(serverFilters(state.filters));
          state.filters = f;
          // The mode filter narrows rows already read; the others change the query.
          if (requery) {
            state.page = 0;
            refresh('filter');
          }
          render(ctx);
        },
        showFinished: state.showFinished,
        showFinishedOverridden: showFinishedOverridden(state.filters),
        onToggleFinished: (on) => {
          state.showFinished = on;
          state.page = 0;
          refresh('show-finished');
          render(ctx);
        },
        resetDisabled: resetDisabled(),
        onReset: handleReset,
        onSelect: (taskId) => {
          state.selectedTaskId = taskId;
          // A different task opens at its top.
          state.scroll.detail = 0;
          loadTaskDetail(taskId);
        },
        onApprove: handleApprove,
        onStart: handleStart,
        onCopyPrompt: handleCopyPrompt,
        onCancel: handleCancel,
        onPark: handlePark,
        onUnpark: handleUnpark,
        onAmend: handleAmend,
        onSetStatus: handleSetStatus,
      });

      renderHeadlessRuns(root, {
        runs: state.headlessRuns,
        selectedRun: state.selectedRun,
        selectedRunId: state.selectedRunId,
        agentFilter: state.runAgentFilter,
        colors: c,
        onAgentFilterChange: (agent) => {
          state.runAgentFilter = agent;
          render(ctx);
        },
        onSelect: openRun,
        onBack: () => {
          state.selectedRunId = null;
          state.selectedRun = null;
          render(ctx);
        },
        onCopy: handleCopyCommand,
      });

      renderDeadLetters(root, {
        deadLetters: state.deadLetters,
        truncated: state.deadLettersTruncated,
        expanded: state.deadLettersExpanded,
        colors: c,
        onToggle: () => {
          state.deadLettersExpanded = !state.deadLettersExpanded;
          render(ctx);
        },
        onRequeue: handleRequeue,
      });
    }
  }

  /**
   * The launch log for a task, if one was recorded. Matched on the full task id the
   * backend resolved from the log's 8-char prefix, so a prefix collision (which the
   * backend reports as unresolved) never links to the wrong task.
   */
  function runForTask(taskId: string): HeadlessRun | undefined {
    return state.headlessRuns.find(r => r.task_id === taskId);
  }

  function renderHeader(parent: HTMLElement, c: ThemeColors): void {
    const header = document.createElement('div');
    header.style.cssText = `display:flex;align-items:center;gap:12px;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid ${c.border};`;

    header.innerHTML = `
      <span style="font-size:14px;font-weight:600;color:${c.accent}">Task Queue</span>
      <span style="color:${c.muted};font-size:11px">${escHtml(listCountLabel(
        state.filters, state.showFinished, state.openTasks.length, state.pageTotal, state.pageRead,
      ))}</span>
      ${state.openTruncated
        ? `<span style="color:${c.error};font-size:11px" title="The task-queue API returns at most one page. Open records past it are not shown.">open list truncated</span>`
        : ''}
      <span style="margin-left:auto;display:flex;align-items:center;gap:6px">
        <span id="tq-ws-dot" style="display:inline-block;width:6px;height:6px;border-radius:50%"></span>
        <span id="tq-ws-label" style="color:${c.muted};font-size:11px"></span>
      </span>
    `;

    // Cache the badge nodes for updateConnectionBadge(). render() rebuilds the header,
    // so these are re-seated on every render and must not be captured elsewhere.
    wsDotEl = header.querySelector<HTMLElement>('#tq-ws-dot');
    wsLabelEl = header.querySelector<HTMLElement>('#tq-ws-label');
    updateConnectionBadge();

    // Refresh button
    const refreshBtn = document.createElement('button');
    refreshBtn.textContent = '\u21BB';
    Object.assign(refreshBtn.style, {
      background: 'transparent', color: c.muted, border: `1px solid ${c.border}`,
      borderRadius: '3px', padding: '2px 8px', fontSize: '14px', cursor: 'pointer',
    });
    refreshBtn.addEventListener('click', () => {
      state.loading = true;
      render(api.context);
      refresh('refresh-button');
    });
    header.appendChild(refreshBtn);

    parent.appendChild(header);
  }

  // ── WebSocket ─────────────────────────────────────────────────────

  wsClient = createWsClient();
  wsClient.onEvent((event) => {
    if (event.type === '_connected' || event.type === '_disconnected') {
      const next = event.type === '_connected';
      // Connection state never reaches render(). render() does root.innerHTML = '',
      // so calling it from here tore down and rebuilt the whole panel on every failed
      // reconnect — every 5s, forever, losing scroll position and any open dropdown.
      if (state.wsConnected === next) return;
      state.wsConnected = next;
      updateConnectionBadge();
    } else if (event.type === 'tasks') {
      debouncedRefresh(performance.now());
    }
  });

  // ── Context changes ───────────────────────────────────────────────

  unsubCtx = api.onContextChange((ctx) => render(ctx));

  // ── Initial load ──────────────────────────────────────────────────

  refresh('mount');
  loadRoster();
  // Re-open what was open when CloudCLI last unmounted the tab, through the normal read
  // path. Whatever no longer exists closes quietly (see loadTaskDetail).
  if (saved.selectedTaskId) {
    state.selectedTaskId = saved.selectedTaskId;
    loadTaskDetail(saved.selectedTaskId, true);
  }
  if (saved.selectedRunId) {
    state.selectedRunId = saved.selectedRunId;
    loadRunDetail(saved.selectedRunId, true);
  }

  // Store cleanup ref
  (container as unknown as { _tqCleanup: () => void })._tqCleanup = () => {
    // Save first, before anything is torn down: CloudCLI calls unmount() on every switch
    // to a chat, and this is the last moment root still holds the scroll offset.
    captureScroll();
    saveView();
    disposed = true;
    listLoads.retire();
    secondaryLoads.retire();
    runLoads.retire();
    detailLoads.retire();
    copyFallback?.remove();
    copyFallback = null;
    if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
    if (wsClient) wsClient.close();
    if (unsubCtx) unsubCtx();
    if (refreshTimer) clearTimeout(refreshTimer);
  };
}

export function unmount(container: HTMLElement): void {
  const cleanup = (container as unknown as { _tqCleanup?: () => void })._tqCleanup;
  if (cleanup) cleanup();
  container.innerHTML = '';
}
