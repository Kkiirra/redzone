import { Logger } from '../types/review-session';

export type ProblemId = 'session' | 'hooks' | 'claude-silent' | 'node';

/** Something that stops Redzone from working. It stays on screen until whatever raised it clears it. */
export interface Problem {
  id: ProblemId;
  /** What is wrong, in one line: the red row at the top of the Redzone panel. */
  title: string;
  /** What it means and what to do: the row's tooltip. */
  detail: string;
  /** Run when the row is clicked. Without a fix, the click opens the log. */
  fix?: { label: string; command: string };
}

/**
 * The setup problems found so far: hooks missing, a session that failed to start, Claude running
 * without its hooks, and so on. Redzone never limps along silently: each one is shown in the panel
 * and the status bar, and written to the log.
 */
export class Problems {
  private readonly items = new Map<ProblemId, Problem>();

  constructor(
    private readonly logger: Logger,
    private readonly onChange: () => void,
  ) {}

  set(problem: Problem): void {
    const known = this.items.get(problem.id);
    if (known?.title === problem.title && known.detail === problem.detail) return;
    this.items.set(problem.id, problem);
    this.logger.error(`${problem.title}. ${problem.detail}`);
    this.onChange();
  }

  clear(id: ProblemId): void {
    if (this.items.delete(id)) this.onChange();
  }

  list(): Problem[] {
    return [...this.items.values()];
  }
}
