/**
 * The prompt a Start passes to its session, and the text Copy start prompt puts on the
 * clipboard. One function so the two cannot drift: the copied prompt is meant to do in a
 * chat exactly what the headless Start does in the background.
 *
 * Its own module, with no imports, because both sides need it: server.ts spawns with it,
 * and the UI bundle (index.ts) copies it. launch-policy.ts imports fs and js-yaml, which
 * the browser bundle must not pull in.
 *
 * The id is checked here, against the route id shape, and a RangeError is thrown for any
 * other. The server checks VALID_ID first anyway; the UI's Copy start prompt passes the id
 * the API returned, and a queue file planted by a same-uid process can carry any `id`, which
 * the copy would then put in the operator's own voice (audit F-03). Only the id goes in,
 * never the summary or description: both are the submitter's free text, and neither the
 * dispatcher nor this plugin puts free text into a launch prompt.
 */
const PROMPT_ID = /^[a-zA-Z0-9_-]{1,128}$/;

export function startPrompt(taskId: string): string {
  if (!PROMPT_ID.test(taskId)) throw new RangeError('not a task id');
  return `You have a pending task (id=${taskId}). Read it from task-queue-mcp via get_task. `
    + 'Claim it (update status to in-progress), then execute the task.';
}
