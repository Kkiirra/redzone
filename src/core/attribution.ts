export type Verdict = 'claude' | 'other' | 'unknown';

/** One tool-use notification from the agent (see src/agent/claude-hooks.ts). */
export interface AgentEvent {
  /** Epoch ms when the hook ran. */
  t: number;
  /** `end`: the turn ended or was interrupted (Stop / Interrupt), so unfinished tool calls are over. */
  ev: 'pre' | 'post' | 'end';
  tool?: string;
  /** tool_use_id, when given; pairs a pre with its post. */
  id?: string | null;
  cwd?: string | null;
  sid?: string | null;
  /** Absolute path for file tools (Edit, Write, ...); absent for Bash and others. */
  file?: string | null;
}

/** Decides who wrote a file change. */
export interface AttributionPolicy {
  /** Called at session start: forget old activity, scope events to this workspace. */
  reset(root: string): void;
  ingest(event: AgentEvent): void;
  /** In-scope agent events since the last reset (0: the agent never reported anything). */
  readonly eventsSeen: number;
  /** The user just saved this file in an editor: the write that follows is theirs. */
  noteUserSave(rel: string): void;
  /** A branch was checked out: git is rewriting files that nobody edited. */
  noteBranchSwitch?(): void;
  /** `mtimeMs` is when the change was written (roughly now, for deletions). */
  classify(rel: string, mtimeMs: number): Verdict;
  /** For the log: which tool call made `classify` say "claude". */
  explain?(rel: string, mtimeMs: number): string | undefined;
  /** The agent session whose tool call wrote `rel` at `mtimeMs`, if the hooks reported one. */
  sessionOf?(rel: string, mtimeMs: number): string | undefined;
}
