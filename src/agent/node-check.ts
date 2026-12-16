import { execFile } from 'child_process';
import { promisify } from 'util';

const run = promisify(execFile);
let answer: Promise<boolean | undefined> | undefined;

/**
 * Claude Code runs our hooks as `node ~/.redzone/hook.js` from the user's shell. Can that shell find
 * node? Asked once per window. `undefined` means it couldn't tell (shell missing or too slow), and only
 * a definite "no" is worth reporting.
 */
export function shellHasNode(): Promise<boolean | undefined> {
  answer ??= ask();
  return answer;
}

async function ask(): Promise<boolean | undefined> {
  if (process.platform === 'win32') return undefined;
  try {
    // interactive login shell, since node is often put on the PATH by .zshrc (nvm, fnm, ...)
    await run(process.env.SHELL || '/bin/sh', ['-ilc', 'command -v node'], { timeout: 8000 });
    return true;
  } catch (e) {
    // a non-zero exit status is "not found"; a spawn error or a timeout leaves `code` a string or null
    return typeof (e as { code?: unknown }).code === 'number' ? false : undefined;
  }
}
