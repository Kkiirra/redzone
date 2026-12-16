import * as vscode from 'vscode';
import { CHANGES_VIEW_ID } from '../ui/view-ids';
import { CLAUDE_EXTENSION_ID } from './send-to-claude';

/** The id VS Code gives to a container that an extension contributes: `workbench.view.extension.<id>`. */
const CLAUDE_CONTAINER = 'workbench.view.extension.claude-sidebar-secondary';

/**
 * Put the Redzone view into another view container (the same thing as "Move View" in VS Code). The command
 * is VS Code's own `vscode.moveViews`; it puts the view last in the container and opens it. It does not say
 * whether the container exists, so the Claude Code extension is checked first.
 */
async function moveTo(containerId: string): Promise<void> {
  await vscode.commands.executeCommand('vscode.moveViews', { viewIds: [CHANGES_VIEW_ID], destinationId: containerId });
}

/** Redzone goes under the Claude Code chat, in its side bar. */
export async function dockBelowClaude(): Promise<void> {
  if (!vscode.extensions.getExtension(CLAUDE_EXTENSION_ID)) {
    void vscode.window.showWarningMessage('Redzone: the Claude Code extension was not found.');
    return;
  }
  await moveTo(CLAUDE_CONTAINER);
}
