import type { ThemeColors, Task } from '../types.ts';
import { escHtml, ago, statusColor, priorityColor, priorityIcon, MONO } from './styles.ts';
import {
  STATUS_ORDER,
  VALID_STATUSES,
  VALID_TASK_TYPES,
  VALID_WORKFLOW_MODES,
  WORKFLOW_MODE_DISPLAY,
  isTerminal,
  isWorkflowMode,
} from '../vocabulary.ts';
import { agentOptions } from '../agent-options.ts';

/**
 * The list's filter state. `mode` filters on `workflow_mode` — added with #543, because the
 * queue's three modes are the difference between "an operator has to press Start" and "this
 * and everything downstream of it runs unattended", and there was no way to ask which.
 */
export interface TaskFilters {
  agent: string;
  status: string;
  taskType: string;
  mode: string;
}

interface TaskRowHandlers {
  onSelect: (taskId: string) => void;
  onApprove: (taskId: string) => void;
  /** Headless Start. index.ts confirms first, naming the agent. */
  onStart: (taskId: string, agent: string) => void;
  /** Copy the Start prompt, to paste into a chat the operator is watching. */
  onCopyPrompt: (taskId: string) => void;
  onCancel: (taskId: string) => void;
  onPark: (taskId: string) => void;
  onUnpark: (taskId: string) => void;
  onAmend: (taskId: string) => void;
  onSetStatus: (taskId: string, status: string) => void;
}

interface TaskListOptions extends TaskRowHandlers {
  colors: ThemeColors;
  /**
   * The Open section: every non-terminal task, or null when the list is one flat filtered
   * list (an agent, status or type filter is set). See paging.ts.
   */
  open: Task[] | null;
  /** The open read hit the API's page ceiling. Shown, never hidden. */
  openTruncated: boolean;
  /**
   * Whether a page was read. False only for the unfiltered list with "Show finished" off:
   * then there is no Recent section, no heading and no pager.
   */
  pageRead: boolean;
  /** One page: of the Recent section, or of the flat filtered list. In the API's order. */
  page: Task[];
  /** Records matching the paged query in all, across every page. */
  pageTotal: number;
  /** 0-based page number, and how many pages there are. */
  pageIndex: number;
  pages: number;
  /** The server predates `offset`: this is page 1 and there is no other. */
  offsetUnsupported: boolean;
  onPage: (page: number) => void;
  filters: TaskFilters;
  onFilterChange: (filters: TaskFilters) => void;
  /** Agent names from the launch policy (GET /agents); [] when it couldn't be read. */
  roster: string[];
  /** Every agent an earlier load showed, from the view state. */
  seenAgents: string[];
  /** The "Show finished" checkbox. */
  showFinished: boolean;
  /** A status filter is set, so it decides what is read: the checkbox is shown disabled. */
  showFinishedOverridden: boolean;
  onToggleFinished: (on: boolean) => void;
  /** The view is already at its reset state, so Reset has nothing to do. */
  resetDisabled: boolean;
  onReset: () => void;
}

const PRIORITY_ORDER: Record<string, number> = {
  'urgent': 0,
  'high': 1,
  'normal': 2,
};

export function sortTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    const pa = PRIORITY_ORDER[a.payload.priority ?? 'normal'] ?? 2;
    const pb = PRIORITY_ORDER[b.payload.priority ?? 'normal'] ?? 2;
    if (pa !== pb) return pa - pb;
    // The `?? 99` is for a status written by something newer than this build, not for one
    // the plugin knows about: STATUS_ORDER is keyed by the vocabulary, so a known status
    // without a position does not compile. `routing-failed` reaching this fallback and
    // sorting below `cancelled` is vikunja#558.
    const sa = STATUS_ORDER[a.status as keyof typeof STATUS_ORDER] ?? 99;
    const sb = STATUS_ORDER[b.status as keyof typeof STATUS_ORDER] ?? 99;
    if (sa !== sb) return sa - sb;
    return new Date(b.created).getTime() - new Date(a.created).getTime();
  });
}

function groupByAgent(tasks: Task[]): Map<string, Task[]> {
  const groups = new Map<string, Task[]>();
  for (const t of tasks) {
    const agent = t.target_agent;
    if (!groups.has(agent)) groups.set(agent, []);
    groups.get(agent)!.push(t);
  }
  return groups;
}

export function renderTaskList(container: HTMLElement, opts: TaskListOptions): void {
  const { colors: c, filters, onFilterChange } = opts;
  const loaded = [...(opts.open ?? []), ...opts.page];

  // Collect unique values for filters. Agents don't come from the loaded rows alone: the
  // agent filter is applied by the API, so with one set the rows are that agent's only, and
  // the dropdown would shrink to it (#1889 (id 1972)). See agent-options.ts.
  const agents = agentOptions({
    roster: opts.roster,
    seen: opts.seenAgents,
    loaded: loaded.map(t => t.target_agent),
    selected: filters.agent,
  });
  // Union the observed statuses with the known vocabulary, so `parked` is selectable even
  // when nothing is parked yet — otherwise a brand-new status is undiscoverable until the
  // operator has already used it somewhere else.
  const statuses = [...new Set([...loaded.map(t => t.status), ...VALID_STATUSES])].sort();
  const types = [...new Set([...loaded.map(t => t.task_type), ...VALID_TASK_TYPES])].sort();
  // Same union for modes. Not derived from the tasks alone: `manual-then-auto` exists to be
  // asked for, and until one is queued nothing would offer it (vikunja#543).
  const modes = [...new Set([
    ...loaded.map(t => t.workflow_mode).filter((m): m is string => !!m),
    ...VALID_WORKFLOW_MODES,
  ])].sort();

  // The agent, status and type filters are applied by the API (paging.ts). The mode filter
  // is not an API filter, so it narrows the rows already read. A record with no
  // `workflow_mode` matches no mode filter rather than being folded into the queue's
  // default: older tasks predate the field, and claiming they are `semi-auto` would be this
  // plugin inventing a value the queue never wrote.
  const byMode = (ts: Task[]): Task[] => (filters.mode ? ts.filter(t => t.workflow_mode === filters.mode) : ts);
  const open = opts.open === null ? null : byMode(opts.open);
  const page = byMode(opts.page);

  // Filter bar
  const filterBar = document.createElement('div');
  Object.assign(filterBar.style, {
    display: 'flex', gap: '12px', marginBottom: '16px', flexWrap: 'wrap', alignItems: 'center',
  });

  const showFinishedTitle = opts.showFinishedOverridden
    ? 'A status filter is set, so it decides which tasks are read. Clear it to use this.'
    : 'Also read and show completed, failed and cancelled tasks';
  const selectStyle = `background:${c.surface};color:${c.text};border:1px solid ${c.border};border-radius:4px;padding:4px 8px;font-family:${MONO};font-size:12px;`;

  filterBar.innerHTML = `
    <label style="color:${c.muted};font-size:12px">Agent
      <select id="tq-filter-agent" style="${selectStyle}">
        <option value="">all</option>
        ${agents.map(a => `<option value="${escHtml(a)}" ${filters.agent === a ? 'selected' : ''}>${escHtml(a)}</option>`).join('')}
      </select>
    </label>
    <label style="color:${c.muted};font-size:12px">Status
      <select id="tq-filter-status" style="${selectStyle}">
        <option value="">all</option>
        ${statuses.map(s => `<option value="${escHtml(s)}" ${filters.status === s ? 'selected' : ''}>${escHtml(s)}</option>`).join('')}
      </select>
    </label>
    <label style="color:${c.muted};font-size:12px">Type
      <select id="tq-filter-type" style="${selectStyle}">
        <option value="">all</option>
        ${types.map(t => `<option value="${escHtml(t)}" ${filters.taskType === t ? 'selected' : ''}>${escHtml(t)}</option>`).join('')}
      </select>
    </label>
    <label style="color:${c.muted};font-size:12px">Mode
      <select id="tq-filter-mode" style="${selectStyle}">
        <option value="">all</option>
        ${modes.map(m => `<option value="${escHtml(m)}" ${filters.mode === m ? 'selected' : ''}>${escHtml(m)}</option>`).join('')}
      </select>
    </label>
    <label style="color:${c.muted};font-size:12px;display:inline-flex;align-items:center;gap:4px;${opts.showFinishedOverridden ? 'opacity:0.5;' : ''}" title="${escHtml(showFinishedTitle)}">
      <input type="checkbox" id="tq-show-finished" ${opts.showFinished ? 'checked' : ''} ${opts.showFinishedOverridden ? 'disabled' : ''}>
      Show finished
    </label>
    <button type="button" id="tq-reset" style="${selectStyle}cursor:pointer;" title="${escHtml('Clear the filters, the page, the selection and the scroll position')}" ${opts.resetDisabled ? 'disabled' : ''}>Reset</button>
  `;
  container.appendChild(filterBar);

  // Bind filter events
  for (const [id, key] of [
    ['tq-filter-agent', 'agent'],
    ['tq-filter-status', 'status'],
    ['tq-filter-type', 'taskType'],
    ['tq-filter-mode', 'mode'],
  ] as const) {
    const el = filterBar.querySelector(`#${id}`) as HTMLSelectElement;
    el?.addEventListener('change', () => {
      onFilterChange({ ...filters, [key]: el.value });
    });
  }
  const finishedBox = filterBar.querySelector('#tq-show-finished') as HTMLInputElement | null;
  finishedBox?.addEventListener('change', () => opts.onToggleFinished(finishedBox.checked));
  const resetBtn = filterBar.querySelector('#tq-reset') as HTMLButtonElement | null;
  resetBtn?.addEventListener('click', () => { if (!resetBtn.disabled) opts.onReset(); });

  if (open !== null) {
    // Open: grouped by agent and sorted by priority and status, as the whole list was.
    const truncNote = opts.openTruncated
      ? ` <span style="color:${c.error};font-size:11px;text-transform:none;letter-spacing:0" title="The task-queue API returns at most one page. Open records past it are not shown.">truncated</span>`
      : '';
    container.appendChild(sectionHeading(`Open (${open.length})${truncNote}`, c));
    if (open.length === 0) {
      container.appendChild(emptyNote(filters.mode ? 'No open tasks match the mode filter.' : 'No open tasks.', c));
    }
    for (const [agent, agentTasks] of groupByAgent(sortTasks(open))) {
      const group = document.createElement('div');
      group.className = 'tq-up';
      group.style.marginBottom = '20px';
      const header = document.createElement('div');
      header.style.cssText = `color:${c.accent};font-size:13px;font-weight:600;margin-bottom:8px;text-transform:uppercase;letter-spacing:0.5px;`;
      header.textContent = `${agent} (${agentTasks.length})`;
      group.appendChild(header);
      for (const task of agentTasks) group.appendChild(taskRow(task, c, opts));
      container.appendChild(group);
    }
  }

  // No page read: the unfiltered list with "Show finished" off. Open is the whole list.
  if (!opts.pageRead) return;

  // Recent (or the filtered list): one page, in the API's order, newest first.
  const title = open !== null ? 'Recent' : 'Matching';
  container.appendChild(sectionHeading(`${title} (${opts.pageTotal})`, c));
  container.appendChild(pager(opts, c));
  if (page.length === 0) {
    const none = opts.showFinished || opts.showFinishedOverridden
      ? 'No tasks match filters.'
      : 'No open tasks match filters. Tick "Show finished" to include finished ones.';
    container.appendChild(emptyNote(opts.pageTotal === 0 ? none : 'No tasks on this page match the mode filter.', c));
  }
  const rows = document.createElement('div');
  rows.className = 'tq-up';
  rows.style.marginBottom = '20px';
  for (const task of page) rows.appendChild(taskRow(task, c, opts, true));
  container.appendChild(rows);
}

function sectionHeading(html: string, c: ThemeColors): HTMLElement {
  const h = document.createElement('div');
  h.style.cssText = `color:${c.text};font-size:13px;font-weight:600;margin:8px 0 10px;padding-bottom:4px;border-bottom:1px solid ${c.border};text-transform:uppercase;letter-spacing:0.5px;`;
  // Callers pass fixed text, counts and fixed markup only; nothing from a task.
  h.innerHTML = html;
  return h;
}

function emptyNote(text: string, c: ThemeColors): HTMLElement {
  const empty = document.createElement('div');
  empty.style.cssText = `color:${c.muted};text-align:center;padding:16px;font-size:12px;`;
  empty.textContent = text;
  return empty;
}

/** Newer / Older and "page N of M", or the old-server notice in their place. */
function pager(opts: TaskListOptions, c: ThemeColors): HTMLElement {
  const bar = document.createElement('div');
  bar.style.cssText = `display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:11px;color:${c.muted};`;
  if (opts.offsetUnsupported) {
    bar.style.color = c.warn;
    bar.textContent = 'Page 1 only: this task-queue-mcp predates paging (needs 0.22.0).';
    return bar;
  }
  const newer = makeButton('← Newer', c.accent, c, () => opts.onPage(opts.pageIndex - 1));
  const older = makeButton('Older →', c.accent, c, () => opts.onPage(opts.pageIndex + 1));
  newer.disabled = opts.pageIndex <= 0;
  older.disabled = opts.pageIndex >= opts.pages - 1;
  for (const b of [newer, older]) if (b.disabled) { b.style.opacity = '0.4'; b.style.cursor = 'default'; }
  const label = document.createElement('span');
  label.textContent = `page ${opts.pageIndex + 1} of ${opts.pages}`;
  bar.append(newer, label, older);
  return bar;
}

/** One task row. `showAgent` for the ungrouped sections, where no heading names it. */
function taskRow(task: Task, c: ThemeColors, h: TaskRowHandlers, showAgent = false): HTMLElement {
  const { onSelect, onApprove, onStart, onCopyPrompt, onCancel, onPark, onUnpark } = h;
  const row = document.createElement('div');
  const sc = statusColor(task.status, c);
  const priority = task.payload.priority ?? 'normal';
  const pIcon = priorityIcon(priority);
  const pColor = priorityColor(priority, c);

  const isParked = task.status === 'parked';

  Object.assign(row.style, {
    display: 'flex', alignItems: 'center', gap: '10px',
    padding: '8px 12px', marginBottom: '2px',
    background: c.surface, border: `1px solid ${c.border}`, borderRadius: '4px',
    cursor: 'pointer', fontSize: '12px', transition: 'border-color 0.15s',
    // Parked rows read as deliberately set aside: muted and dashed, still present.
    ...(isParked ? { opacity: '0.65', borderStyle: 'dashed' } : {}),
  });

  row.addEventListener('mouseenter', () => { row.style.borderColor = c.accent; });
  row.addEventListener('mouseleave', () => { row.style.borderColor = c.border; });
  row.addEventListener('click', () => onSelect(task.id));

  const shortId = task.id.slice(0, 8);

  // Mode marker, shown only when the mode changes what happens without an operator.
  // `semi-auto` is 98% of the queue and is what a reader already assumes; badging it
  // too would make the column noise instead of signal.
  const mode = task.workflow_mode;
  const modeBadge = isWorkflowMode(mode) && mode !== 'semi-auto'
    ? `<span style="color:${c[WORKFLOW_MODE_DISPLAY[mode].tone]};font-size:10px;border:1px solid currentColor;border-radius:3px;padding:0 4px;flex-shrink:0" title="${escHtml(WORKFLOW_MODE_DISPLAY[mode].hint)}">${escHtml(mode)}</span>`
    : '';

  row.innerHTML = `
    <span style="color:${c.muted};min-width:64px;font-size:11px" title="${escHtml(task.id)}">${escHtml(shortId)}</span>
    ${pIcon ? `<span style="color:${pColor};font-size:11px;font-weight:700;min-width:24px">${pIcon}</span>` : '<span style="min-width:24px"></span>'}
    <span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${sc};flex-shrink:0" title="${escHtml(task.status)}"></span>
    <span style="color:${sc};min-width:90px;font-size:11px">${escHtml(task.status)}</span>
    ${showAgent ? `<span style="color:${c.accent};min-width:70px;font-size:11px">${escHtml(task.target_agent)}</span>` : ''}
    <span style="color:${c.muted};min-width:60px;font-size:11px">${escHtml(task.task_type)}</span>
    ${modeBadge}
    <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escHtml(task.summary)}">${escHtml(task.summary)}</span>
    <span style="color:${c.muted};font-size:11px;min-width:55px;text-align:right">${ago(task.created)}</span>
  `;

  // Action buttons (inline, prevent click propagation)
  const actions = document.createElement('span');
  actions.style.cssText = 'display:flex;gap:4px;flex-shrink:0;';

  // One Start since v0.15.0: headless, with the dispatcher's argv. Copy start prompt is
  // the interactive path: a plugin cannot open a CloudCLI chat, so it hands over the
  // prompt to paste into one.
  if (task.status === 'approved') {
    actions.appendChild(makeButton('Copy start prompt', c.accent, c, () => onCopyPrompt(task.id)));
    actions.appendChild(makeButton('Start (headless)', c.warn, c, () => onStart(task.id, task.target_agent)));
  }

  if (task.status === 'pending-approval' || task.status === 'submitted') {
    const approveBtn = makeButton('Approve', c.ok, c, () => onApprove(task.id));
    actions.appendChild(approveBtn);
  }

  // Lifecycle controls: cancel and park/unpark, non-terminal tasks only. Amend lives
  // in the detail view — it needs the description in front of you to write a useful one.
  if (!isTerminal(task.status)) {
    actions.appendChild(makeButton('Cancel', c.error, c, () => onCancel(task.id)));
    actions.appendChild(
      isParked
        ? makeButton('Unpark', c.ok, c, () => onUnpark(task.id))
        : makeButton('Park', c.muted, c, () => onPark(task.id)),
    );
  }

  row.appendChild(actions);
  return row;
}

function makeButton(label: string, color: string, c: ThemeColors, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.textContent = label;
  Object.assign(btn.style, {
    background: 'transparent', color, border: `1px solid ${color}`, borderRadius: '3px',
    padding: '2px 8px', fontSize: '11px', cursor: 'pointer', fontFamily: MONO,
  });
  btn.addEventListener('mouseenter', () => { if (!btn.disabled) btn.style.background = c.dim; });
  btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
  btn.addEventListener('click', (e) => { e.stopPropagation(); if (!btn.disabled) onClick(); });
  return btn;
}
