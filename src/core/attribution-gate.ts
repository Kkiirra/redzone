import { foldForeignChange } from '../diff/fold';
import { ChangedFile } from '../types/changed-file';
import { AttributionPolicy } from './attribution';

/** What to do with a change that is about to be listed for review. */
export type GateDecision =
  /** List it: the agent made it (or we did, by rejecting). */
  | { action: 'list' }
  /** Author not known yet (agent events may still arrive): look again shortly. */
  | { action: 'wait' }
  /** Someone else made it and the agent has nothing pending in this file: adopt it as the baseline. */
  | { action: 'adopt' }
  /** Someone else made it on top of pending agent changes: the baseline with their edit folded in. */
  | { action: 'fold'; baseline: string };

export interface GateInput {
  policy: AttributionPolicy;
  /** The extension itself just wrote this content. */
  isOwnWrite: boolean;
  rel: string;
  /** When the change was written (roughly now, for a deletion). */
  mtimeMs: number;
  existing?: ChangedFile;
  /** New content; undefined if deleted. */
  nextContent: string | undefined;
  baseline: string | undefined;
}

/** Decides, with no side effects, whose change this is: the agent's is listed, everyone else's isn't. */
export function judgeChange(input: GateInput): GateDecision {
  const { policy, existing, nextContent, baseline } = input;
  if (input.isOwnWrite) return { action: 'list' };

  const verdict = policy.classify(input.rel, input.mtimeMs);
  if (verdict === 'claude') return { action: 'list' };
  if (verdict === 'unknown') return { action: 'wait' };

  if (!existing) return { action: 'adopt' };
  const previous = existing.status === 'deleted' ? undefined : existing.diff.currentContent;
  if (previous === undefined || nextContent === undefined || baseline === undefined) return { action: 'list' };
  // edits outside the agent's hunks are absorbed, edits inside them stay part of the hunk
  return { action: 'fold', baseline: foldForeignChange(input.rel, baseline, previous, nextContent) };
}
