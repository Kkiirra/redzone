import { Logger } from '../types/review-session';

/**
 * Answers "why was this file (not) reviewed?" in the log. A line is written only when a subject's state
 * changes, so an agent touching one file hundreds of times, or git churning temp files, cannot flood it.
 */
export class WhyLog {
  private readonly states = new Map<string, string>();

  constructor(
    private readonly logger: Logger,
    private readonly maxSubjects = 2000,
  ) {}

  /** Log `msg` unless `subject` is already known to be in `state`. */
  note(subject: string, state: string, msg: string): void {
    if (this.states.get(subject) === state) return;
    if (!this.states.has(subject) && this.states.size >= this.maxSubjects) {
      this.states.delete(this.states.keys().next().value as string);
    }
    this.states.set(subject, state);
    this.logger.info(`[why] ${msg}`);
  }

  /** `subject` left the state it was logged in (a deleted file is back): its next state is logged again. */
  forget(subject: string): void {
    this.states.delete(subject);
  }

  clear(): void {
    this.states.clear();
  }
}
