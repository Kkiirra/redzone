import * as vscode from 'vscode';
import { BASE_SCHEME } from './diff-editor-manager';

const KEY = 'redzone.diffSettingsRestore';
/** For each overridden `diffEditor.*` setting: did the user have a global value, and which. */
type Saved = Record<string, { had: boolean; value?: unknown }>;

/**
 * VS Code only exposes these diff-editor behaviours as global settings:
 *  - `diffEditor.codeLens`        (off by default) - needed for our Keep/Undo buttons inside diffs;
 *  - `diffEditor.renderSideBySide` - false gives the Cursor-like inline layout where removed lines
 *    are real red lines inside your (editable) file and added lines are green;
 *  - `diffEditor.hideOriginalLineNumbers` - the inline layout shows two columns of line numbers (the
 *    snapshot's and the file's); only the file's are wanted, they are the ones editors and @-mentions use.
 * They are switched on while a review diff is open and put back exactly as they were as soon as the
 * last review diff closes. The previous values are persisted, so a crash cannot leave them changed,
 * and a setting the user changes in the meantime is left alone.
 */
export class ReviewDiffSettings implements vscode.Disposable {
  private readonly sub: vscode.Disposable;
  private timer?: NodeJS.Timeout;
  /** Diffs currently being opened: no restore while > 0 (the tab does not exist yet). */
  private holds = 0;
  /** apply/restore run strictly one after another (they read-then-write global settings). */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly state: vscode.Memento,
    /** While true, keep the settings even if no review diff is open (avoids settings writes + relayout). */
    private readonly keep: () => boolean = () => false,
  ) {
    this.sub = vscode.window.tabGroups.onDidChangeTabs(() => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.restoreIfIdle(), 400);
    });
  }

  private cfg() {
    return vscode.workspace.getConfiguration('diffEditor');
  }

  hold(): () => void {
    this.holds++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.holds--;
      }
    };
  }

  private serial(fn: () => Promise<void>): Promise<void> {
    this.chain = this.chain.then(fn, fn);
    return this.chain;
  }

  apply(inline: boolean): Promise<void> {
    return this.serial(() => this.doApply(inline));
  }

  restore(): Promise<void> {
    return this.serial(() => this.doRestore());
  }

  private async doApply(inline: boolean): Promise<void> {
    const wanted: Record<string, unknown> = { codeLens: true };
    if (inline) {
      wanted.renderSideBySide = false;
      wanted.hideOriginalLineNumbers = true;
    }
    const saved: Saved = { ...(this.state.get<Saved>(KEY) ?? {}) };
    let changed = false;
    for (const [key, value] of Object.entries(wanted)) {
      const global = this.cfg().inspect(key)?.globalValue;
      if (global === value) continue; // already as wanted (by the user, or by us earlier)
      // differs from ours: either never overridden, or the user changed it since -> that is what to restore
      saved[key] = { had: global !== undefined, value: global };
      changed = true;
    }
    if (!changed) return;
    await this.state.update(KEY, saved);
    for (const [key, value] of Object.entries(wanted)) {
      if (this.cfg().inspect(key)?.globalValue !== value) {
        await this.cfg().update(key, value, vscode.ConfigurationTarget.Global);
      }
    }
  }

  /** Put the user's settings back (each only if it still has the value we set). */
  private async doRestore(): Promise<void> {
    const saved = this.state.get<Saved>(KEY);
    if (!saved) return;
    const ours: Record<string, unknown> = { codeLens: true, renderSideBySide: false, hideOriginalLineNumbers: true };
    for (const [key, prev] of Object.entries(saved)) {
      if (this.cfg().inspect(key)?.globalValue === ours[key]) {
        await this.cfg().update(key, prev.had ? prev.value : undefined, vscode.ConfigurationTarget.Global);
      }
    }
    await this.state.update(KEY, undefined);
  }

  hasReviewDiffOpen(): boolean {
    return vscode.window.tabGroups.all.some((g) =>
      g.tabs.some((t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === BASE_SCHEME),
    );
  }

  private async restoreIfIdle(): Promise<void> {
    if (this.holds === 0 && !this.keep() && !this.hasReviewDiffOpen()) await this.restore();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.sub.dispose();
  }
}
