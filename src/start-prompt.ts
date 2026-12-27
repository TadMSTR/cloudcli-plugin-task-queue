/**
 * The prompt a Start passes to its session, and the text Copy start prompt puts on the
 * clipboard. One function so the two cannot drift: the copied prompt is meant to do in a
 * chat exactly what the headless Start does in the background.
 *
 * Its own module, with no imports, because both sides need it: server.ts spawns with it,
 * and the UI bundle (index.ts) copies it. launch-policy.ts imports fs and js-yaml, which
 * the browser bundle must not pull in.
 *
 * `taskId` must already be validated (VALID_ID on the server; on the UI side it is an id
 * the API returned). Only the id goes in, never the summary or description: both are the
 * submitter's free text, and neither the dispatcher nor this plugin puts free text into a
 * launch prompt.
 */
export function startPrompt(taskId: string): string {
  return `You have a pending task (id=${taskId}). Read it from task-queue-mcp via get_task. `
    + 'Claim it (update status to in-progress), then execute the task.';
}
