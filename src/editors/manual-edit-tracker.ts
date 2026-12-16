import * as vscode from 'vscode';
import { ReviewManager } from '../core/review-manager';
import { toRelative } from '../utils/path-utils';

type Phase = 'unconfirmed' | 'confirmed';

/**
 * Tells the review core which saves are yours.
 *
 * Without this, a file you save would first look like "someone else, maybe the agent" until the agent's
 * hook events settled the question a few seconds later. When you saved from an editor right after typing,
 * the write that follows is yours; saying so at once makes it disappear from the review immediately.
 * Agent changes in the same file stay pending, and nothing an agent wrote can be hidden this way: a
 * tool call that names the very file still counts as the agent's.
 */
export class ManualEditTracker implements vscode.Disposable {
  /**
   * Per document: 'unconfirmed' = a first content change was seen (it could still be a reload from disk),
   * 'confirmed' = the document became dirty, so you really typed (or undid something).
   */
  private readonly phases = new Map<string, Phase>();
  private readonly subscriptions: vscode.Disposable[];

  /** Overridable so tests (whose window has no reliable focus) can simulate a focused window. */
  isWindowFocused: () => boolean = () => vscode.window.state.focused;

  constructor(private readonly manager: ReviewManager) {
    this.subscriptions = [
      vscode.workspace.onDidChangeTextDocument((e) => this.onEdit(e)),
      vscode.workspace.onDidSaveTextDocument((doc) => void this.onSave(doc)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.phases.delete(doc.uri.toString())),
    ];
  }

  private relativePath(doc: vscode.TextDocument): string | undefined {
    const root = this.manager.root;
    return this.manager.active && root && doc.uri.scheme === 'file' ? toRelative(root, doc.uri.fsPath) : undefined;
  }

  /** Are you the one editing this document right now (window focused, document in the active editor)? */
  private isYouEditing(doc: vscode.TextDocument): boolean {
    return this.isWindowFocused() && vscode.window.activeTextEditor?.document === doc;
  }

  private onEdit(e: vscode.TextDocumentChangeEvent): void {
    const doc = e.document;
    const key = doc.uri.toString();
    const phase = this.phases.get(key);

    if (doc.isDirty) {
      // A document becomes dirty only through a real edit; a reload from disk never does that.
      if (phase === 'unconfirmed') {
        this.phases.set(key, 'confirmed');
      } else if (!phase && e.contentChanges.length > 0 && this.relativePath(doc) && this.isYouEditing(doc)) {
        this.phases.set(key, 'confirmed'); // dirty at once, e.g. Cmd+Z right after a save
      }
      return;
    }
    if (e.contentChanges.length === 0 || phase === 'confirmed') return;
    if (phase === 'unconfirmed') {
      this.phases.delete(key); // two changes in a row and the document never became dirty: reloads from disk
      return;
    }
    // VS Code reports isDirty=false for the very first keystroke too, so a first change is only a
    // candidate until a later event shows the document dirty.
    if (this.relativePath(doc) && this.isYouEditing(doc)) this.phases.set(key, 'unconfirmed');
  }

  private async onSave(doc: vscode.TextDocument): Promise<void> {
    const key = doc.uri.toString();
    const confirmed = this.phases.get(key) === 'confirmed';
    this.phases.delete(key);
    const rel = this.relativePath(doc);
    if (!confirmed || !rel) return;

    this.manager.noteUserSave(rel);
    this.manager.notifyPathEvent(doc.uri.fsPath);
    await this.manager.flush();
    await this.manager.reconsiderUserSave(rel);
  }

  dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
  }
}
