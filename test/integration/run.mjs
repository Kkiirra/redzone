import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { runTests } from '@vscode/test-electron';

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionDevelopmentPath = path.resolve(here, '../..');
const extensionTestsPath = path.resolve(here, 'suite/index.cjs');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'review-it-ws-'));
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'review-it-ud-'));
process.env.REVIEW_IT_WORKSPACE = workspace;
// deterministic: never depend on whatever hooks exist in the developer's real ~/.claude
fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
fs.writeFileSync(path.join(workspace, '.vscode', 'settings.json'), JSON.stringify({ 'redzone.diffView': 'off', 'redzone.autoStartSession': false, 'redzone.autoInstallHooks': 'never', 'redzone.openNextAfterReview': true }));

try {
  await runTests({
    extensionDevelopmentPath,
    extensionTestsPath,
    launchArgs: [workspace, '--disable-extensions', '--user-data-dir', userData, '--disable-workspace-trust'],
  });
} catch (e) {
  console.error('Integration tests failed:', e);
  process.exit(1);
} finally {
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(userData, { recursive: true, force: true });
}
