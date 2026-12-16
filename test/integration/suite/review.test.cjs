// Runs inside a real VS Code instance: real FileSystemWatcher, commands, diff editor, tree.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');

const ws = process.env.REVIEW_IT_WORKSPACE;
const abs = (rel) => path.join(ws, rel);
const read = (rel) => fs.readFileSync(abs(rel), 'utf8');
const write = (rel, c) => {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
  fs.writeFileSync(abs(rel), c);
};
const until = async (cond, what, ms = 15000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for: ${what}`);
};

const lines = (...l) => l.join('\n') + '\n';
const BASE = lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j');
const CHANGED = lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'I', 'j', 'k');

suite('Redzone (integration)', function () {
  let api;

  /**
   * Starts a session and plays the agent: a Bash tool call that never ends, so every file written from now
   * on counts as the agent's (as with a real agent running commands). Saves made from an editor still count as the user's.
   */
  const startReview = async () => {
    await vscode.commands.executeCommand('redzone.startSession');
    await until(() => api.manager.active, 'session to become active');
    api.manager.ingestAgentEvent({ t: Date.now(), ev: 'pre', tool: 'Bash', id: 'integration-agent', cwd: ws });
  };

  /** An agent Edit call on one file (the way Claude Code writes files), as opposed to the generic Bash window. */
  const agentEdit = (rel, content) => {
    const id = `edit-${Math.random().toString(36).slice(2)}`;
    const event = { tool: 'Edit', id, cwd: ws, file: abs(rel) };
    api.manager.ingestAgentEvent({ ...event, t: Date.now(), ev: 'pre' });
    write(rel, content);
    api.manager.ingestAgentEvent({ ...event, t: Date.now(), ev: 'post' });
  };

  suiteSetup(async () => {
    for (let i = 1; i <= 5; i++) write(`src/file${i}.ts`, BASE);
    write('keep/untouched.ts', 'untouched\n');
    write('node_modules/pkg/index.js', 'module.exports = 1;\n');
    write('.gitignore', 'gen/\n');
    write('gen/artifact.txt', 'built\n');
    const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'redzone');
    assert.ok(ext, 'extension under test is installed');
    api = await ext.activate();
  });

  test('ships green / red defaults for the diff colours', () => {
    const colors = vscode.workspace.getConfiguration('workbench').inspect('colorCustomizations').defaultValue || {};
    assert.strictEqual(colors['diffEditor.insertedLineBackground'], '#2ea04326');
    assert.strictEqual(colors['diffEditor.removedLineBackground'], '#f8514926');
  });

  test('registers all commands', async () => {
    const cmds = await vscode.commands.getCommands(true);
    for (const c of [
      'startSession', 'finishSession', 'resetSession', 'openDiff', 'acceptFile', 'rejectFile',
      'acceptHunk', 'rejectHunk', 'acceptAll', 'rejectAll', 'refresh',
    ]) {
      assert.ok(cmds.includes(`redzone.${c}`), `missing command ${c}`);
    }
  });

  test('full review scenario', async () => {
    await startReview();
    assert.strictEqual(api.manager.info().filesSnapshotted, 8); // node_modules excluded, gen/ git-ignored, +.vscode/settings.json
    assert.strictEqual(api.manager.info().pending, 0);

    // "the AI" modifies five files through the real file system
    for (let i = 1; i <= 5; i++) write(`src/file${i}.ts`, CHANGED);
    await until(() => api.manager.info().pending === 5, 'five changes detected by the real watcher');
    write('node_modules/pkg/index.js', 'tampered\n');
    write('gen/more.txt', 'agent build output\n');

    // tree: a flat list of files under "Changes", each with its folder in the description
    const roots = api.tree.getChildren();
    assert.deepStrictEqual(roots.map((r) => r.kind), ['session', 'changes']);
    const changes = api.tree.getChildren(roots[1]);
    assert.strictEqual(changes.length, 5);
    assert.ok(changes.every((n) => n.kind === 'file'));
    const item = api.tree.getTreeItem(changes[0]);
    assert.ok(/^src\/file\d\.ts$/.test(item.label), `folder sits left of the name: ${item.label}`);
    assert.strictEqual(item.description, '+3 −2');

    // native diff editor: left = snapshot (virtual doc), right = real file
    await vscode.commands.executeCommand('redzone.openDiff', 'src/file1.ts');
    await until(
      () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).some(
        (t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === 'redzone' && t.label === 'file1.ts'),
      'diff editor tab',
    );
    const left = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: 'redzone', path: '/src/file1.ts', query: 'original' }));
    assert.strictEqual(left.getText(), BASE);

    const doc = await vscode.workspace.openTextDocument(abs('src/file1.ts'));
    await vscode.window.showTextDocument(doc, { preview: false });

    // accept one hunk (the way the Changes view buttons do), reject another
    const hunks = api.manager.getEntry('src/file1.ts').diff.hunks;
    assert.strictEqual(hunks.length, 3);
    await vscode.commands.executeCommand('redzone.acceptHunk', { path: 'src/file1.ts', hunkId: hunks[0].id });
    assert.strictEqual(await api.manager.getBaselineText('src/file1.ts'), lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'));
    const rej = api.manager.getEntry('src/file1.ts').diff.hunks.find((h) => h.proposedText === 'I\n');
    await vscode.commands.executeCommand('redzone.rejectHunk', { path: 'src/file1.ts', hunkId: rej.id });
    assert.strictEqual(read('src/file1.ts'), lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'));
    // the open editor picked up the on-disk change
    await until(() => doc.getText() === read('src/file1.ts'), 'open document to reload');

    // accept whole file, reject another file
    await vscode.commands.executeCommand('redzone.acceptFile', 'src/file1.ts');
    assert.strictEqual(api.manager.getEntry('src/file1.ts'), undefined);
    assert.strictEqual(read('src/file1.ts'), lines('a', 'B', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'));
    await vscode.commands.executeCommand('redzone.rejectFile', 'src/file2.ts');
    assert.strictEqual(read('src/file2.ts'), BASE);
    // file1 was the active editor, so accepting it moved on to the next pending file automatically
    await until(() => {
      const ed = vscode.window.activeTextEditor;
      return ed && /file[2-5]\.ts$/.test(ed.document.uri.fsPath);
    }, 'next file opened after review');
    await until(() => api.manager.info().pending === 3, 'three pending left');

    // new + deleted files through the real watcher
    write('src/new.ts', 'new\n');
    fs.rmSync(abs('src/file5.ts'));
    await until(() => api.manager.getEntry('src/new.ts') && api.manager.getEntry('src/file5.ts'), 'added + deleted detected');
    assert.strictEqual(api.manager.getEntry('src/new.ts').status, 'added');
    assert.strictEqual(api.manager.getEntry('src/file5.ts').status, 'deleted');
    await vscode.commands.executeCommand('redzone.rejectFile', 'src/new.ts');
    await vscode.commands.executeCommand('redzone.rejectFile', 'src/file5.ts');
    assert.ok(!fs.existsSync(abs('src/new.ts')));
    assert.strictEqual(read('src/file5.ts'), BASE);

    // auto-advance put the cursor on the first hunk (line 2) of the next file; "next change"
    // moves to its second hunk (line 9), the third (line 11), then on to the next file
    const at = () => {
      const ed = vscode.window.activeTextEditor;
      return ed ? `${path.basename(ed.document.uri.fsPath)}:${ed.selection.active.line + 1}` : '';
    };
    await until(() => at() === 'file3.ts:2', `cursor on first hunk of file3 (at ${at()})`);
    await vscode.commands.executeCommand('redzone.nextChange');
    await until(() => at() === 'file3.ts:9', `second hunk (at ${at()})`);
    await vscode.commands.executeCommand('redzone.nextChange');
    await until(() => at() === 'file3.ts:11', `third hunk (at ${at()})`);
    await vscode.commands.executeCommand('redzone.nextChange');
    await until(() => at() === 'file4.ts:2', `next file (at ${at()})`);

    // git-ignored build output never showed up
    assert.strictEqual(api.manager.getEntry('gen/more.txt'), undefined);

    // keep a multi-selection of files (what the tree passes when several rows are selected)
    const pendingNodes = api.tree.getChildren(api.tree.getChildren()[1]).filter((n) => n.group === 'pending');
    await vscode.commands.executeCommand('redzone.acceptFile', pendingNodes[0], pendingNodes);
    assert.strictEqual(api.manager.info().pending, 0);
    await vscode.commands.executeCommand('redzone.acceptAll'); // no-op, must not fail
    await vscode.commands.executeCommand('redzone.finishSession');
    await until(() => !api.manager.active, 'session to finish');

    // nothing unrelated was touched
    assert.strictEqual(read('keep/untouched.ts'), 'untouched\n');
    assert.strictEqual(read('node_modules/pkg/index.js'), 'tampered\n');
  });

  test('your own typing + save is not listed for review (but agent edits still are)', async () => {
    // the previous test's last diff closes asynchronously and re-opens a plain editor: let that settle
    await new Promise((r) => setTimeout(r, 2500));
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await startReview();
    const doc = await vscode.workspace.openTextDocument(abs('keep/untouched.ts'));
    const ed = await vscode.window.showTextDocument(doc, { preview: false });
    api.manualEdits.isWindowFocused = () => true; // the headless test window has no reliable OS focus
    await ed.edit((b) => b.insert(new vscode.Position(0, 0), 'my line\n')); // like Cmd+Enter typing
    await doc.save();
    await new Promise((r) => setTimeout(r, 1500));
    assert.strictEqual(api.manager.getEntry('keep/untouched.ts'), undefined, 'manual edit auto-accepted');
    assert.strictEqual(await api.manager.getBaselineText('keep/untouched.ts'), 'my line\nuntouched\n');

    // an external (agent) write to the same file is still reviewed
    agentEdit('keep/untouched.ts', 'my line\nuntouched\nagent line\n');
    await until(() => api.manager.getEntry('keep/untouched.ts'), 'agent edit detected');

    // typing into a file that already has pending AI changes is NOT auto-accepted
    const ed2 = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(abs('keep/untouched.ts')), { preview: false });
    await until(() => ed2.document.getText().includes('agent line'), 'editor reloaded');
    // VS Code may have replaced the editor widget while reloading: take a fresh one right before editing
    const ed3 = await vscode.window.showTextDocument(ed2.document, { preview: false });
    await ed3.edit((b) => b.insert(new vscode.Position(0, 0), 'x\n'));
    await ed3.document.save();
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(api.manager.getEntry('keep/untouched.ts'), 'still pending');
    await vscode.commands.executeCommand('redzone.acceptAll');
    await vscode.commands.executeCommand('redzone.finishSession');
    await until(() => !api.manager.active, 'finished');
  });

  test('Reject on an open file changes the editor text immediately and saves it', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    write('keep/instant.ts', lines('a', 'b', 'c', 'd'));
    await startReview();
    const uri = vscode.Uri.file(abs('keep/instant.ts'));
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    write('keep/instant.ts', lines('a', 'B', 'c', 'd'));
    await until(() => api.manager.getEntry('keep/instant.ts') && doc.getText() === lines('a', 'B', 'c', 'd'), 'change seen by model and editor');

    const hunk = api.manager.getEntry('keep/instant.ts').diff.hunks[0];
    await vscode.commands.executeCommand('redzone.rejectHunk', { path: 'keep/instant.ts', hunkId: hunk.id });
    // no waiting: the buffer was edited directly, not reloaded from disk later
    assert.strictEqual(doc.getText(), lines('a', 'b', 'c', 'd'));
    assert.strictEqual(doc.isDirty, false);
    assert.strictEqual(read('keep/instant.ts'), lines('a', 'b', 'c', 'd'));
    assert.strictEqual(api.manager.getEntry('keep/instant.ts'), undefined);

    // like Cmd+Z: the rejected text comes back into the buffer, unsaved -> it is yours: not highlighted
    await vscode.commands.executeCommand('redzone.openDiff', 'keep/instant.ts'); // nothing pending: no diff
    const ws = new vscode.WorkspaceEdit();
    ws.replace(uri, new vscode.Range(1, 0, 1, 1), 'B');
    await vscode.workspace.applyEdit(ws);
    assert.strictEqual(doc.isDirty, true);
    const original = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: 'redzone', path: '/keep/instant.ts', query: 'original' }));
    await until(() => original.getText() === doc.getText(), 'left side follows your unsaved text (no highlight)');
    await doc.save();
    await until(() => read('keep/instant.ts') === lines('a', 'B', 'c', 'd'), 'saved');
    await new Promise((r) => setTimeout(r, 600));
    assert.strictEqual(api.manager.getEntry('keep/instant.ts'), undefined);

    await vscode.commands.executeCommand('redzone.finishSession');
    await until(() => !api.manager.active, 'finished');
  });

  test('menu toggles flip their setting, where it is set', async () => {
    const cfg = () => vscode.workspace.getConfiguration('redzone');
    // autoStartSession is set in the workspace settings by run.mjs: the toggle must write there
    assert.strictEqual(cfg().get('autoStartSession'), false);
    await vscode.commands.executeCommand('redzone.toggleAutoStart');
    await until(() => cfg().get('autoStartSession') === true, 'auto-start on');
    assert.strictEqual(cfg().inspect('autoStartSession').workspaceValue, true);
    await vscode.commands.executeCommand('redzone.toggleAutoStart'); // the "…: On" entry turns it off
    await until(() => cfg().get('autoStartSession') === false, 'auto-start off');

    const before = cfg().get('openNextAfterReview');
    await vscode.commands.executeCommand('redzone.toggleOpenNext');
    await until(() => cfg().get('openNextAfterReview') === !before, 'open-next flipped');
    await vscode.commands.executeCommand('redzone.toggleOpenNextOff'); // either entry flips the value
    await until(() => cfg().get('openNextAfterReview') === before, 'open-next back');

    const jump = cfg().get('jumpToNextHunk');
    await vscode.commands.executeCommand('redzone.toggleJumpToNextHunk');
    await until(() => cfg().get('jumpToNextHunk') === !jump, 'jump-to-next flipped');
    await vscode.commands.executeCommand('redzone.toggleJumpToNextHunkOff');
    await until(() => cfg().get('jumpToNextHunk') === jump, 'jump-to-next back');
  });

  test('a commit keeps the files it contains, and only those', async () => {
    const { execFileSync } = require('child_process');
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: ws, stdio: 'pipe' });
    write('c/one.ts', BASE);
    write('c/two.ts', BASE);
    write('c/loose.ts', BASE); // never added to git
    git('init', '-q');
    git('add', 'c/one.ts', 'c/two.ts');
    git('commit', '-q', '-m', 'base');
    await new Promise((r) => setTimeout(r, 1500)); // the session must start after the commit above, not within its second

    await startReview();
    agentEdit('c/one.ts', CHANGED);
    agentEdit('c/two.ts', CHANGED);
    fs.unlinkSync(abs('c/loose.ts')); // an untracked file removed again: no commit can ever contain it
    await until(() => api.manager.getEntry('c/one.ts') && api.manager.getEntry('c/two.ts') && api.manager.getEntry('c/loose.ts'), 'all three files pending');

    git('add', 'c/one.ts');
    git('commit', '-q', '-m', 'only one');
    await until(() => !api.manager.getEntry('c/one.ts'), 'the committed file to be kept');
    assert.ok(api.manager.getEntry('c/two.ts'), 'the file that was not committed is still pending');
    await until(() => !api.manager.getEntry('c/loose.ts'), 'the deleted file git never had to be kept with the commit');
    const kept = api.manager.getResolved().find((r) => r.path === 'c/one.ts');
    assert.strictEqual(kept && kept.decision, 'accepted');
    assert.strictEqual(read('c/one.ts'), CHANGED, 'keeping never touches the file');

    // with the option off a commit changes nothing
    await vscode.workspace.getConfiguration('redzone').update('keepOnCommit', false, vscode.ConfigurationTarget.Workspace);
    git('add', 'c/two.ts');
    git('commit', '-q', '-m', 'second');
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(api.manager.getEntry('c/two.ts'), 'still pending: keep on commit is off');
    await vscode.workspace.getConfiguration('redzone').update('keepOnCommit', undefined, vscode.ConfigurationTarget.Workspace);

    // writing the setting touched .vscode/settings.json, which counts as the agent's change here; finishing with pending files would ask first
    await new Promise((r) => setTimeout(r, 1000));
    await vscode.commands.executeCommand('redzone.acceptAll');
    await vscode.commands.executeCommand('redzone.finishSession');
    await until(() => !api.manager.active, 'finished');
  });

  test('a file the agent deletes while it is open turns its review view into the deletion view', async () => {
    write('d/gone.ts', BASE);
    await startReview();
    assert.ok(await api.diffs.open('d/gone.ts', false, { allowUnchanged: true, preview: false }), 'review view opened');
    const diffTab = () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .find((t) => t.input instanceof vscode.TabInputTextDiff && /gone\.ts$/.test(t.input.original.path));
    assert.strictEqual(diffTab().input.modified.scheme, 'file', 'before: the right side is the real file');

    fs.unlinkSync(abs('d/gone.ts')); // the agent's rm
    await until(() => api.manager.getEntry('d/gone.ts')?.status === 'deleted', 'the deletion to be listed');
    // the editor still holds the old text, so the plain view would show no difference at all
    await until(() => diffTab()?.input.modified.scheme === 'redzone', 'the open view to show the deletion');

    await vscode.commands.executeCommand('redzone.acceptAll');
    await vscode.commands.executeCommand('redzone.finishSession');
    await until(() => !api.manager.active, 'finished');
  });

  test('a reviewed version opens as a diff with the file as it is now, also when the file is gone or back', async () => {
    write('v/doomed.ts', BASE);
    await startReview();
    const versionTab = () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .find((t) => t.input instanceof vscode.TabInputTextDiff && t.input.original.scheme === 'redzone-reviewed');
    const texts = async () => {
      const { original, modified } = versionTab().input;
      return [(await vscode.workspace.openTextDocument(original)).getText(), (await vscode.workspace.openTextDocument(modified)).getText()];
    };
    const versionNode = () => {
      const file = api.tree.getChildren().flatMap((n) => (n.kind === 'group' && n.group === 'resolved' ? api.tree.getChildren(n) : []))[0];
      return api.tree.getChildren(file)[0];
    };

    await new Promise((r) => setTimeout(r, 1000)); // let the file watcher come up
    fs.unlinkSync(abs('v/doomed.ts')); // the agent's rm, and the user keeps it
    await until(() => api.manager.getEntry('v/doomed.ts')?.status === 'deleted', 'the deletion to be listed');
    await vscode.commands.executeCommand('redzone.acceptFile', 'v/doomed.ts');
    await until(() => api.manager.getResolved().some((f) => f.path === 'v/doomed.ts'), 'listed as reviewed');

    // the file is gone: its old text against nothing
    await vscode.commands.executeCommand('redzone.openVersion', versionNode());
    await until(() => versionTab(), 'the version diff');
    assert.deepStrictEqual(await texts(), [BASE, '']);

    // brought back while that diff is open: it now compares with the file, the same text on both sides
    await api.manager.restoreVersion('v/doomed.ts', versionNode().version.key); // the command asks first
    await until(() => versionTab()?.input.modified.scheme === 'file', 'the open diff to show the file');
    assert.deepStrictEqual(await texts(), [BASE, BASE]);
    await vscode.window.tabGroups.close(versionTab());

    // edited since: the diff shows the edit
    write('v/doomed.ts', BASE + 'more\n');
    await vscode.commands.executeCommand('redzone.openVersion', versionNode());
    await until(() => versionTab(), 'the version diff after an edit');
    assert.deepStrictEqual(await texts(), [BASE, BASE + 'more\n']);

    await vscode.commands.executeCommand('redzone.finishSession');
    await until(() => !api.manager.active, 'finished');
    await until(() => !versionTab(), 'the version tab to close with the session');
  });
});
