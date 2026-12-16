# Redzone – Review Claude Code Changes 🐙

Claude Code just touched twelve files. Redzone shows you exactly what changed, right in the editor, so you can keep
the good parts and undo the rest before anything gets committed.

![Redzone demo](media/demo.gif)

Edits show up as an inline diff with Keep / Undo for each change or whole file. Only what the agent wrote is listed:
your own typing, formatters and git stay out of the review. The file remains editable the whole time, and Redzone never
touches git.

## Features

- Inline diff: removed lines in red, added in green, Keep / Undo / Send to Claude on every change
- Keep / Undo per change, per file or for the whole session
- Pending and Reviewed lists, grouped by branch and Claude session
- Send a selection, a change or a file back to the Claude Code chat
- Optional auto-keep for files that end up in a git commit

## Requirements

- VS Code 1.85+
- [Claude Code for VS Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code)
- Node.js on your PATH (runs the hook script)

Tested on macOS. Linux and Windows should work, but I haven't tried them yet. 🐸

## Getting started

Install Redzone from the Marketplace and open a project. A session starts on its own. The first time, Redzone offers to
add the Claude Code hooks to the project; accept and restart Claude Code, since hooks are only read at startup. Without
them Redzone can't tell Claude's edits from yours.

| Action | Mac | Windows / Linux |
| --- | --- | --- |
| Keep change | `⌘⌥Y` | `Ctrl+Alt+Y` |
| Undo change | `⌘⌥N` | `Ctrl+Alt+N` |
| Keep file | `⌘⌥⇧Y` | `Ctrl+Alt+Shift+Y` |
| Undo file | `⌘⌥⇧N` | `Ctrl+Alt+Shift+N` |
| Next / previous change | `⌘⌥.` / `⌘⌥,` | `Ctrl+Alt+.` / `Ctrl+Alt+,` |

Everything else is in the command palette under `Redzone:`. If a file isn't showing up, `Redzone: Show Log` says why.

## Settings

All settings are under `redzone.*`.

| Setting | Default | |
| --- | --- | --- |
| `enabled` | `true` | Turn Redzone on or off |
| `autoStartSession` | `true` | Start a session when a folder is opened |
| `autoInstallHooks` | `ask` | `ask`, `always` or `never` |
| `keepOnCommit` | `true` | Files that land in a commit count as kept |
| `respectGitignore` | `true` | Skip git-ignored files |
| `excludePatterns` | `node_modules`, `.git`, `dist`, ... | Globs that are never reviewed |
| `maxFileSize` | `2097152` | Files larger than this (bytes) are not reviewed |
| `openNextAfterReview` | `false` | Open the next pending file when one is done |
| `jumpToNextHunk` | `false` | Jump to the next change after Keep / Undo |
| `inlineDiff` | `true` | Inline diff instead of side-by-side |
| `diffView` | `always` | `always` shows every opened file in the review view, `off` opens diffs only from the list |
| `codeLensStyle` | `color` | Keep / Undo buttons as `color` dots or plain `icons` |
| `selectionButton` | `false` | Show a "Send to Claude" button over selected text |
| `expandFiles` | `true` | Show each file's changes expanded in the Changes view |
| `showAcceptedFiles` | `true` | Show Kept / Undone sections in the Changes view |
| `debounceMs` | `300` | Delay for coalescing file system events |
| `snapshotMemoryBudget` | `67108864` | Bytes of baseline kept in memory, the rest goes to a temp directory |

## How it works

Redzone snapshots the workspace when a session starts. Claude Code hooks write a line (time, tool, file path) to
`~/.redzone/events.jsonl` for every tool call. A file change that falls inside a tool call is Claude's. Anything else is
yours and becomes the new baseline. Diffs are computed against the baseline: Keep moves it forward, Undo writes it back.

The hooks never record file contents or commands, and nothing goes over the network.

## What it changes on your machine

- `~/.redzone/hook.js` and `~/.redzone/events.jsonl`
- `.claude/settings.local.json` in the project: the hooks are appended, the rest of the file is left alone. The file is
  added to `.git/info/exclude`, so it never gets committed.
- While a review diff is open, three editor settings (`diffEditor.renderSideBySide`, `diffEditor.codeLens`,
  `diffEditor.hideOriginalLineNumbers`) are switched and restored when it closes.

To remove it, run `Redzone: Remove Claude Code Hooks`, uninstall the extension, and delete `~/.redzone/` if you want.

## Limitations

- **Undo overwrites the file.** 🐢 Slow down here. It writes the stored original back, so edits you made after Claude's change are lost if
  you confirm. Redzone asks first when the file changed, but it can't bring anything back. Undo on a file Claude created
  deletes it. Commit or stash what you care about before `Undo All`.
- Changes made while the hooks aren't loaded (Claude Code not restarted after installing them) count as yours and
  aren't shown.
- Files above `maxFileSize` and paths matched by `excludePatterns` or `.gitignore` aren't reviewed.
- Redzone relies on things Claude Code doesn't promise to keep stable: the hook config format, the hook payload and the
  chat commands used for sending. If an update breaks it, please open an issue.
- It's 0.x, so settings and behaviour can still change. Early days, feedback welcome.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
