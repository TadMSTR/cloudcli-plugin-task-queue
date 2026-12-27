/**
 * Extract task-dispatcher's direct-run argv literal from its Python source, and shape this
 * plugin's argv for comparison with it.
 *
 * Split out of `launch-argv-parity.ts` for the reason `python-sets.ts` was split out of the
 * vocabulary gate: the gate calls `process.exit` at module scope and cannot be imported by
 * a test, and a parser a gate's verdict rests on needs tests of its own.
 *
 * WHAT IS READ
 *
 * In `launch_agent_headless()` the dispatcher builds a directly-launched agent's argv as
 * one line:
 *
 *     argv = ["claude", "-p", "--dangerously-skip-permissions", prompt]
 *
 * This finds every line of the form `argv = [ ... ]` whose first element is the string
 * `"claude"`, at any indent, and parses its elements. An element is either a plain string
 * literal or the bare name `prompt`; anything else (an f-string, a call, a splat, a
 * backslash escape) makes that line unparseable and it is returned as such, so the caller
 * fails loudly rather than comparing against a guess. The fixer and audit launch sites
 * spell their argv inline in a call, not as `argv = [...]`, and are not this contract.
 *
 * Nothing here executes Python.
 */

/** Placeholders both sides are mapped onto, so the binary path and prompt text drop out. */
export const BIN = '<claude>';
export const PROMPT = '<prompt>';

export type ParsedArgv = { ok: true; argv: string[] } | { ok: false; line: string };

/** Parse the inside of a Python list literal into BIN/PROMPT/plain strings, or null. */
export function parseArgvElements(body: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  let expectItem = true;
  while (i < body.length) {
    const ch = body[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === ',') {
      if (expectItem) return null; // `[, x]` or `[x,, y]`
      expectItem = true;
      i++;
      continue;
    }
    if (!expectItem) return null; // two items with no comma between them
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let val = '';
      while (j < body.length && body[j] !== ch) {
        if (body[j] === '\\') return null; // refuse rather than mis-decode
        val += body[j];
        j++;
      }
      if (j >= body.length) return null; // unterminated
      out.push(val);
      i = j + 1;
      expectItem = false;
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(body.slice(i));
    if (ident && ident[0] === 'prompt') {
      // Only a bare name: `prompt.strip()` or `prompt[0]` is something else.
      const after = body.slice(i + ident[0].length).trimStart();
      if (after !== '' && !after.startsWith(',')) return null;
      out.push(PROMPT);
      i += ident[0].length;
      expectItem = false;
      continue;
    }
    return null; // any other expression
  }
  return out;
}

/**
 * Every `argv = ["claude", ...]` line in `source`, parsed. The binary element is mapped to
 * BIN. An empty result means the extraction found nothing; the caller decides what that
 * means (the gate fails).
 */
export function dispatcherDirectArgvs(source: string): ParsedArgv[] {
  const found: ParsedArgv[] = [];
  const re = /^[ \t]*argv = \[(.*)\][ \t]*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    if (!/^\s*["']claude["']/.test(m[1])) continue;
    const parsed = parseArgvElements(m[1]);
    if (!parsed) {
      found.push({ ok: false, line: m[0].trim() });
      continue;
    }
    found.push({ ok: true, argv: [BIN, ...parsed.slice(1)] });
  }
  return found;
}

/**
 * This plugin's argv with its binary path and prompt replaced by the placeholders.
 * `bin` and `prompt` are the values the caller passed to buildLaunchArgv.
 */
export function normaliseArgv(argv: readonly string[], bin: string, prompt: string): string[] {
  return argv.map((a, i) => (i === 0 && a === bin ? BIN : a === prompt ? PROMPT : a));
}
