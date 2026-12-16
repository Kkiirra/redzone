import { runWithConflictPrompt } from './conflict-ui';
import { rejectMany } from './reject-all';
import { afterReview, captureActive } from './review-flow';
import { Services } from './services';
import { resolveFileTargets } from './targets';

export async function rejectFile(s: Services, arg?: unknown, selection?: unknown): Promise<void> {
  const paths = await resolveFileTargets(s, arg, selection, 'Select a file to undo');
  if (paths.length === 0) return;
  const active = captureActive(s);
  if (paths.length === 1) {
    await runWithConflictPrompt(s, paths[0], 'Undo', (force) => s.manager.rejectFile(paths[0], force));
  } else {
    await rejectMany(s, paths);
  }
  await afterReview(s, paths, active);
}
