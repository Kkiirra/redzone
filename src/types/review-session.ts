export interface ReviewConfig {
  enabled: boolean;
  maxFileSize: number;
  excludePatterns: string[];
  debounceMs: number;
  showAcceptedFiles: boolean;
  /** Files in the Changes view start expanded (their changes visible) or collapsed. */
  expandFiles: boolean;
  snapshotMemoryBudget: number;
  respectGitignore: boolean;
  openNextAfterReview: boolean;
  jumpToNextHunk: boolean;
  autoStartSession: boolean;
  keepOnCommit: boolean;
  autoInstallHooks: 'ask' | 'always' | 'never';
  inlineDiff: boolean;
  /** How files are shown during a session (see editors/review-tab-swapper.ts). */
  diffView: 'always' | 'off';
  codeLensStyle: 'color' | 'icons';
  /** The "Send to Claude" button above a selection. */
  selectionButton: boolean;
}

export const DEFAULT_CONFIG: ReviewConfig = {
  enabled: true,
  maxFileSize: 2 * 1024 * 1024,
  excludePatterns: [
    '**/node_modules/**',
    '**/.git/**',
    '**/dist/**',
    '**/build/**',
    '**/coverage/**',
    '**/.next/**',
    '**/.nuxt/**',
    '**/.turbo/**',
    '**/vendor/**',
    '**/out/**',
    '**/.venv/**',
    '**/__pycache__/**',
  ],
  debounceMs: 300,
  showAcceptedFiles: true,
  expandFiles: true,
  snapshotMemoryBudget: 64 * 1024 * 1024,
  respectGitignore: true,
  openNextAfterReview: false,
  jumpToNextHunk: false,
  autoStartSession: true,
  keepOnCommit: true,
  autoInstallHooks: 'ask',
  inlineDiff: true,
  diffView: 'always',
  codeLensStyle: 'color',
  selectionButton: false,
};

export type SessionStatus = 'inactive' | 'starting' | 'active';

export interface SessionInfo {
  status: SessionStatus;
  root?: string;
  startedAt?: number;
  filesSnapshotted: number;
  filesSkipped: number;
}

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export const nullLogger: Logger = { info() {}, warn() {}, error() {} };

/** Optional integration points supplied by the host (VS Code). */
export interface ReviewHooks {
  /** True if the editor has unsaved changes for this absolute path. */
  isDirty?(absPath: string): boolean;
  /** Text of an editor buffer with unsaved edits for this path, if any (Keep takes what you see). */
  getUnsavedContent?(absPath: string): string | undefined;
  /**
   * Write `newText` over `oldText` through the editor (instant, undoable) if that can be done
   * exactly; false = nothing was changed, the caller writes the file itself.
   */
  writeText?(absPath: string, oldText: string, newText: string): Promise<boolean>;
}
