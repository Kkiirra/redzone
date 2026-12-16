import * as vscode from 'vscode';
import { commitsSince, filesInCommit, findGitDir, pathsNotInHead } from '../utils/git';
import { readConfig } from '../vscode-config';
import { Services } from './services';

/**
 * A file that went into a commit needs no more review: the state you committed is the state you accepted.
 * `run` is called whenever HEAD's reflog changes; it does nothing unless there are new commits in it, and
 * then handles every one of them (several made in a row are reported as a single change).
 * Who made a commit does not matter. Files of the commits that are waiting for review are kept as they
 * are on disk. So are deleted files git never had (created and removed again, untracked): no commit
 * can contain them, and the state it recorded, "no such file", is the state on disk.
 */
export class CommitKeeper {
  /** The newest reflog line already handled. */
  private lastHandled: string | undefined;

  constructor(private readonly s: Services) {}

  async run(): Promise<void> {
    const { manager, logger } = this.s;
    const root = manager.root;
    if (!manager.active || !root || !readConfig().keepOnCommit) return;

    const commits = this.newCommits(root).filter((c) => !this.isBeforeSession(c.time));
    if (commits.length === 0) return;

    const files = new Set<string>();
    for (const c of commits) {
      try {
        for (const f of await filesInCommit(root, c.hash)) files.add(f);
      } catch (e) {
        logger.warn(`Keep on commit: could not list the files of ${c.hash.slice(0, 7)} (${e instanceof Error ? e.message : e}).`);
      }
    }
    for (const f of await this.deletedUntracked(root)) files.add(f);
    if (files.size === 0) return;
    const { accepted, failed } = await manager.acceptAll([...files]);
    logger.info(
      `Commit detected (${commits.length}): kept ${accepted} file(s)${failed.length ? `, ${failed.length} could not be kept` : ''}.`,
    );
    if (accepted > 0) vscode.window.setStatusBarMessage(`Redzone: kept ${accepted} committed file${accepted === 1 ? '' : 's'}`, 4000);
  }

  /** Pending deletions of files that HEAD does not have either. */
  private async deletedUntracked(root: string): Promise<string[]> {
    const deleted = this.s.manager.getPending().filter((f) => f.status === 'deleted').map((f) => f.path);
    if (deleted.length === 0) return [];
    try {
      return await pathsNotInHead(root, deleted);
    } catch (e) {
      this.s.logger.warn(`Keep on commit: could not ask git about deleted files (${e instanceof Error ? e.message : e}).`);
      return [];
    }
  }

  /** The commits recorded since the last call, each once (watchers fire twice). */
  private newCommits(root: string): ReturnType<typeof commitsSince> {
    const gitDir = findGitDir(root);
    const commits = gitDir ? commitsSince(gitDir, this.lastHandled) : [];
    if (commits.length) this.lastHandled = commits[commits.length - 1].line;
    return commits;
  }

  /** A commit from before this session (its event arrived late) has nothing to do with what is pending now. */
  private isBeforeSession(committedAt: number | undefined): boolean {
    const startedAt = this.s.manager.info().startedAt;
    return committedAt !== undefined && startedAt !== undefined && committedAt < Math.floor(startedAt / 1000) * 1000;
  }
}
