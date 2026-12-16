export type DiffStatus = 'added' | 'modified' | 'deleted';
type HunkStatus = 'pending' | 'accepted' | 'rejected';

/**
 * A contiguous region that differs between baseline ("old") and current ("new").
 *
 * Line numbers are 1-based. For a pure insertion `oldLines` is 0 and `oldStart` is the
 * line *before which* the text is inserted; for a pure deletion `newLines` is 0 and
 * `newStart` is the line before which the text was removed.
 */
export interface DiffHunk {
  /** Deterministic: derived from path, position and content, so it is stable for identical inputs. */
  id: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  originalText: string;
  proposedText: string;
  status: HunkStatus;
  /** Up to 3 unchanged lines directly before / after the hunk (used for contextual patching). */
  contextBefore: string[];
  contextAfter: string[];
}

export interface FileDiff {
  filePath: string;
  status: DiffStatus;
  originalContent?: string;
  currentContent?: string;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  hasChanges: boolean;
}
