import { AgentEvent } from '../core/attribution';
import { AgentActivity } from './agent-activity';
import { EventTail } from './event-tail';

/** How many ignored changes, with no sign of the agent at all, before we suspect Claude runs without its hooks. */
const SILENT_AGENT_THRESHOLD = 3;
/**
 * Ignored changes closer together than this count as one burst. A branch switch, pull or folder copy
 * touches hundreds of files at once and says nothing about the hooks.
 */
const BURST_GAP_MS = 5000;

/** Everything behind "did the agent make this change": the activity model, the hook log reader and a counter of ignored changes. */
export class AgentTracking {
  readonly activity: AgentActivity;
  private readonly tail: EventTail;
  private ignored = 0;
  private warned = false;
  private lastIgnoredAt = -Infinity;

  constructor(
    ingest: (e: AgentEvent) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.activity = new AgentActivity();
    this.tail = new EventTail(ingest);
  }

  /** Follow the hook log, but only while a session runs. */
  follow(on: boolean): void {
    if (on) {
      this.tail.start();
    } else {
      this.tail.stop();
      this.ignored = 0;
      this.lastIgnoredAt = -Infinity;
    }
  }

  get ignoredCount(): number {
    return this.ignored;
  }

  /**
   * Count a change ignored as not the agent's. Returns true once, when enough pile up with no agent
   * event at all: Claude probably runs without the hooks loaded.
   */
  noteIgnored(): boolean {
    const t = this.now();
    const sameBurst = t - this.lastIgnoredAt < BURST_GAP_MS;
    this.lastIgnoredAt = t; // a burst stays one burst while changes keep coming
    if (sameBurst) return false;
    this.ignored++;
    if (this.warned || this.ignored < SILENT_AGENT_THRESHOLD || this.activity.eventsSeen > 0) return false;
    this.warned = true;
    return true;
  }

  dispose(): void {
    this.tail.stop();
  }
}
