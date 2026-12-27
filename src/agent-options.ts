// The Agent dropdown's options, as pure code so it has tests (task-queue-plugin-agent-filter-2026-12,
// #1889 (id 1972)).
//
// WHY
//
// 0.15.0 moved the agent filter to the API (paging.ts serverFilters), but the dropdown was
// still built from the loaded rows. With an agent picked, the rows are that agent's only, so
// the dropdown shrank to `all` and the one agent. The options now come from four sources,
// none of them narrowed by the filter:
//
//   roster    agent names from the launch policy, read once per mount from GET /agents;
//   seen      every agent any load has shown, kept in the view state (an agent with tasks
//             but no roster entry, e.g. a retired one);
//   loaded    the rows on screen (what 0.15.0 used);
//   selected  the agent being filtered on.
//
// The roster alone would hide a non-roster agent; the seen set alone is empty when the tab
// opens with a filter restored from sessionStorage, because no unfiltered load happens.
//
// No DOM and no imports, so the browser bundle, the backend and `node --test` can all use it.

/** An agent name as the launch policy accepts one (launch-policy.ts AGENT_NAME_RE). */
export const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** How many remembered agents the view state keeps. Far above the real roster; a bound. */
export const MAX_SEEN_AGENTS = 64;

export function isAgentName(v: unknown): v is string {
  return typeof v === 'string' && AGENT_NAME.test(v);
}

/** The valid, de-duplicated names in `names`, sorted, at most `max` of them. */
function validNames(names: Iterable<unknown>, max = Infinity): string[] {
  const out = new Set<string>();
  for (const n of names) {
    if (out.size >= max) break;
    if (isAgentName(n)) out.add(n);
  }
  return [...out].sort();
}

/**
 * The Agent dropdown's options: the sorted union of every source, with empty strings and
 * anything that isn't an agent name dropped.
 */
export function agentOptions(sources: {
  roster: string[];
  seen: string[];
  loaded: string[];
  selected: string;
}): string[] {
  return validNames([...sources.roster, ...sources.seen, ...sources.loaded, sources.selected]);
}

/** `seen` with the agents of a load added, capped at MAX_SEEN_AGENTS. */
export function rememberAgents(seen: string[], loaded: string[]): string[] {
  return validNames([...seen, ...loaded], MAX_SEEN_AGENTS);
}

/**
 * What GET /agents returns: the launch policy's agent names and nothing else, or [] for an
 * unusable policy. The policy's values (run-as user, project path, launcher) never leave the
 * backend.
 */
export function rosterNames(policy: Record<string, unknown> | null): string[] {
  return policy ? validNames(Object.keys(policy)) : [];
}

/** The `agents` of a GET /agents answer, or [] for anything else. The tab works without it. */
export function parseRoster(data: unknown): string[] {
  const agents = (data !== null && typeof data === 'object' ? data as { agents?: unknown } : {}).agents;
  return Array.isArray(agents) ? validNames(agents) : [];
}
