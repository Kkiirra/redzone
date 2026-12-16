import * as fs from 'fs';
import ignore, { Ignore } from 'ignore';
import { toAbsolute } from '../utils/path-utils';

/**
 * .gitignore support. The files are read directly, git is never run.
 *
 * Rules are only ever added: when a .gitignore changes mid-session, the new version is merged with the
 * old one. Otherwise a file ignored at the start could suddenly look new, and rejecting a new file deletes it.
 */
export class IgnoreRules {
  /** Rule sets that apply below each directory ('' is the root); null if it has no .gitignore. */
  private readonly perDir = new Map<string, Ignore[] | null>();
  private readonly loading = new Map<string, Promise<void>>();

  constructor(
    private readonly root: string,
    readonly enabled: boolean,
  ) {}

  /** Load `<dir>/.gitignore` (and .git/info/exclude for the root), once. */
  loadDir(dir: string): Promise<void> {
    if (!this.enabled || this.perDir.has(dir)) return Promise.resolve();
    let p = this.loading.get(dir);
    if (!p) {
      p = (async () => {
        const sets: Ignore[] = [];
        const files = dir === '' ? ['.gitignore', '.git/info/exclude'] : [`${dir}/.gitignore`];
        for (const f of files) {
          const text = await readOptional(toAbsolute(this.root, f));
          if (text) sets.push(ignore().add(text));
        }
        if (!this.perDir.has(dir)) this.perDir.set(dir, sets.length ? sets : null);
        this.loading.delete(dir);
      })();
      this.loading.set(dir, p);
    }
    return p;
  }

  /** A .gitignore was created or edited: add its rules to the existing ones. */
  async reload(gitignoreRel: string): Promise<void> {
    if (!this.enabled) return;
    const dir = gitignoreRel.includes('/') ? gitignoreRel.slice(0, gitignoreRel.lastIndexOf('/')) : '';
    await this.loadDir(dir);
    const text = await readOptional(toAbsolute(this.root, gitignoreRel));
    if (!text) return;
    const sets = this.perDir.get(dir) ?? [];
    sets.push(ignore().add(text));
    this.perDir.set(dir, sets);
  }

  async ensureAncestors(rel: string): Promise<void> {
    if (!this.enabled) return;
    const parts = rel.split('/');
    const loads: Promise<void>[] = [this.loadDir('')];
    for (let i = 1; i < parts.length; i++) loads.push(this.loadDir(parts.slice(0, i).join('/')));
    await Promise.all(loads);
  }

  /** Check against the rules loaded so far: the path itself and each parent directory. */
  ignores(rel: string, isDir = false): boolean {
    if (!this.enabled) return false;
    const parts = rel.split('/');
    for (let end = 1; end <= parts.length; end++) {
      const target = parts.slice(0, end).join('/');
      const targetIsDir = end < parts.length || isDir;
      if (this.matchAt(target, targetIsDir)) return true;
    }
    return false;
  }

  private matchAt(target: string, isDir: boolean): boolean {
    const parts = target.split('/');
    // a dir's rules apply to paths below it, relative to it
    for (let d = 0; d < parts.length; d++) {
      const dir = parts.slice(0, d).join('/');
      const sets = this.perDir.get(dir);
      if (!sets) continue;
      const sub = parts.slice(d).join('/') + (isDir ? '/' : '');
      if (sets.some((s) => s.ignores(sub))) return true;
    }
    return false;
  }
}

async function readOptional(abs: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(abs, 'utf8');
  } catch {
    return undefined;
  }
}
