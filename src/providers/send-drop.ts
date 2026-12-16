import * as vscode from 'vscode';
import { TreeNode } from './review-tree-provider';

const URI_LIST = 'text/uri-list';

/**
 * Lets the Redzone tree take files and folders dragged from the Explorer and hands them to `send`
 * (which puts them into the Claude Code chat). Dropping anywhere on the tree works.
 */
export class SendDropController implements vscode.TreeDragAndDropController<TreeNode> {
  readonly dropMimeTypes = [URI_LIST];
  readonly dragMimeTypes: string[] = [];

  constructor(private readonly send: (uris: vscode.Uri[]) => Promise<boolean>) {}

  async handleDrop(_target: TreeNode | undefined, data: vscode.DataTransfer): Promise<void> {
    const list = data.get(URI_LIST);
    if (!list) return;
    const uris = (await list.asString())
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => vscode.Uri.parse(l))
      .filter((u) => u.scheme === 'file');
    if (uris.length) await this.send(uris);
  }
}
