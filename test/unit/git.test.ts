import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitsSince, filesInCommit, isCommitReflogLine, pathsNotInHead, readGitBranch, reflogLineTime } from '../../src/utils/git';

const dirs: string[] = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'git-'));
  dirs.push(d);
  return d;
};
afterEach(() => dirs.splice(0).forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

describe('readGitBranch', () => {
  it('reads the branch name, also from a subfolder of the repository', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.git'));
    fs.mkdirSync(path.join(root, 'pkg', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/feat/panel\n');
    expect(readGitBranch(root)).toBe('feat/panel');
    expect(readGitBranch(path.join(root, 'pkg', 'src'))).toBe('feat/panel');
  });

  it('gives a short hash on a detached HEAD', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, '.git'));
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678\n');
    expect(readGitBranch(root)).toBe('a1b2c3d');
  });

  it('follows the .git file of a worktree', () => {
    const root = tmp();
    const real = path.join(root, 'main-repo', '.git', 'worktrees', 'wt');
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, 'HEAD'), 'ref: refs/heads/hotfix\n');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(wt);
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${real}\n`);
    expect(readGitBranch(wt)).toBe('hotfix');
  });

  it('is undefined outside a repository', () => {
    expect(readGitBranch(tmp())).toBeUndefined();
  });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const line = (message: string) => `0000 1111 T <t@t> 1700000000 +0000\t${message}`;

describe('isCommitReflogLine', () => {
  it('accepts every kind of commit entry', () => {
    for (const m of ['commit: fix', 'commit (initial): first', 'commit (amend): again', 'commit (merge): Merge x']) {
      expect(isCommitReflogLine(line(m)), m).toBe(true);
    }
  });

  it('rejects other reflog entries', () => {
    for (const m of ['checkout: moving from a to b', 'pull: Fast-forward', 'rebase (finish): returning', 'reset: moving to HEAD~1', 'cherry-pick: x']) {
      expect(isCommitReflogLine(line(m)), m).toBe(false);
    }
    expect(isCommitReflogLine('commit: no tab, not a reflog line')).toBe(false);
  });
});

describe('reflogLineTime', () => {
  it('reads the unix time of the entry in ms', () => {
    expect(reflogLineTime(line('commit: x'))).toBe(1700000000_000);
    expect(reflogLineTime('garbage')).toBeUndefined();
  });
});

describe('with a real repository', () => {
  const repo = () => {
    const root = tmp();
    git(root, 'init', '-q');
    return root;
  };

  it('lists every commit recorded after the last one handled, oldest first, and skips other entries', () => {
    const root = repo();
    const gitDir = path.join(root, '.git');
    const commit = (name: string) => {
      write(root, `${name}.txt`, '1\n');
      git(root, 'add', '.');
      git(root, 'commit', '-q', '-m', name);
    };
    expect(commitsSince(gitDir)).toEqual([]); // nothing yet
    commit('first');
    const [first] = commitsSince(gitDir);
    expect(first.line).toMatch(/\tcommit \(initial\): first$/);
    expect(first.hash).toBe(git(root, 'rev-parse', 'HEAD').toString().trim());

    commit('second'); // three in a row, as one file change would report them
    git(root, 'checkout', '-q', '-b', 'other');
    commit('third');
    const fresh = commitsSince(gitDir, first.line);
    expect(fresh.map((c) => c.line.split('\t')[1])).toEqual(['commit: second', 'commit: third']);
    expect(commitsSince(gitDir, fresh[1].line)).toEqual([]);
    expect(commitsSince(gitDir, 'a line that is not in the log').length).toBe(3); // scrolled out: everything
    expect(commitsSince(tmp())).toEqual([]);
  });

  it('lists the files of each commit, not just the newest', async () => {
    const root = repo();
    write(root, 'a.txt', '1\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'first');
    write(root, 'b.txt', '1\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'second');
    const [first, second] = commitsSince(path.join(root, '.git'));
    expect(await filesInCommit(root, first.hash)).toEqual(['a.txt']);
    expect(await filesInCommit(root, second.hash)).toEqual(['b.txt']);
  });

  it('lists the files of the newest commit, also the first one and also from a subfolder', async () => {
    const root = repo();
    write(root, 'a.txt', '1\n');
    write(root, 'pkg/b.txt', '1\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'first');
    expect((await filesInCommit(root)).sort()).toEqual(['a.txt', 'pkg/b.txt']);

    write(root, 'a.txt', '2\n');
    write(root, 'pkg/b.txt', '2\n');
    write(root, 'c.txt', '1\n');
    git(root, 'add', 'a.txt', 'pkg/b.txt'); // c.txt stays out of the commit
    git(root, 'commit', '-q', '-m', 'second');
    expect((await filesInCommit(root)).sort()).toEqual(['a.txt', 'pkg/b.txt']);
    expect(await filesInCommit(path.join(root, 'pkg'))).toEqual(['b.txt']); // relative to the folder, others left out
  });

  it('rejects outside a repository', async () => {
    await expect(filesInCommit(tmp())).rejects.toBeTruthy();
  });

  it('tells which paths HEAD has no file for', async () => {
    const root = repo();
    write(root, 'a.txt', '1\n');
    write(root, 'pkg/b.txt', '1\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'first');
    expect(await pathsNotInHead(root, ['a.txt', 'pkg/b.txt', 'never.txt', 'pkg/never.txt'])).toEqual(['never.txt', 'pkg/never.txt']);
    expect(await pathsNotInHead(root, [])).toEqual([]);
    await expect(pathsNotInHead(tmp(), ['a.txt'])).rejects.toBeTruthy();
  });
});
