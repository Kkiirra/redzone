import * as os from 'os';
import * as path from 'path';

/*
 * Everything the extension writes outside the workspace lives in one directory shared by all windows
 * and projects. Paths are computed on use, so tests can point the home directory somewhere temporary.
 */
export const dataDir = () => path.join(os.homedir(), '.redzone');
export const eventsFile = () => path.join(dataDir(), 'events.jsonl');
export const hookScriptPath = () => path.join(dataDir(), 'hook.js');

/**
 * The script Claude Code runs around every matching tool call. It appends one JSON line (time, tool,
 * file name, working directory) to the event log and always exits 0, so it can't block the agent.
 * File contents and commands are not recorded.
 */
export const HOOK_SCRIPT_SOURCE = `#!/usr/bin/env node
// Installed by the "AI Changes Review" VS Code extension. Records when Claude Code tool calls
// start and end, so the extension can tell the agent's edits from yours. Safe to delete.
let data = '';
process.stdin.on('data', (c) => (data += c)).on('end', () => {
  try {
    const fs = require('fs'), path = require('path'), os = require('os');
    const i = JSON.parse(data);
    const ti = i.tool_input || {};
    const line = JSON.stringify({
      t: Date.now(), ev: process.argv[2], tool: i.tool_name, id: i.tool_use_id || null,
      cwd: i.cwd || null, sid: i.session_id || null, file: ti.file_path || ti.notebook_path || null,
    });
    const dir = path.join(os.homedir(), '.redzone');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'events.jsonl'), line + '\\n');
  } catch (e) {}
  process.exit(0);
});
`;
