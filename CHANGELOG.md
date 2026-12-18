# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

## [0.2.2]

- Fix: a checkout followed by a commit in the same Bash command (`git checkout development && git add … && git commit`) still listed every file git rewrote as an agent change, because only the newest reflog entry was checked and by then it was the commit. The latest recent checkout is now found even when commits follow it.

## [0.2.1]

- Fix: switching git branches while Claude Code was running a Bash command (for example `git checkout -b` right after an edit script) listed every file git rewrote as an agent change, so a 3-file edit showed up as dozens of changes. Changes are now held back while git is busy (`.git/index.lock`), and after a checkout the files whose content is just the new branch's are taken out of the review. Your agent's own edits stay listed.

## [0.2.0]

- **Open next file after review** and **Jump to next change after Keep / Undo** are on by default (`redzone.openNextAfterReview`, `redzone.jumpToNextHunk`). Turn them off in settings or from the Redzone menu.

## [0.1.9]

- **Send to Claude button over a selection is off by default** (`redzone.selectionButton`). Turn it on in settings or from the Redzone menu.
- README: the settings table now lists every `redzone.*` setting.

## [0.1.8]

- Docs: new README with a demo GIF, and the display name is now "Redzone – Review Claude Code Changes".

## [0.1.7]

- Fix: right after switching git branches, files you had open flashed a green diff for a few seconds (no buttons, nothing in Pending) and it went away by itself, more visibly in big repositories. The files git rewrote waited for the grace period before being taken as the new original, and in the meantime the old branch was still the original. A branch switch is now recognised and the files it rewrote are settled at once; an agent edit made at the same time is still listed.

## [0.1.6]

- Fix: after you reviewed files and switched git branches there and back, an open review diff of those files showed all the committed changes as green again (nothing in Pending, no buttons). Taking a foreign change as the new original did not tell the open diff, so its left side stayed outdated. It is refreshed now.

## [0.1.5]

- Fix: switching git branches (or a pull, or copying a folder) showed the red "Claude Code is not reporting its edits" error and a warning, although the hooks were fine. Hundreds of changed files at once now count as one burst, so the warning only appears when ignored changes keep coming separately and the agent never reports anything.

## [0.1.4]

- Fix: a folder you copied (Finder, `cp`) or renamed was listed in full as agent changes. The copy keeps the old modification time of the original, which can fall inside an earlier agent tool call, so the new files were taken for the agent's. For files that did not exist at session start the time the file appeared on disk is now used as well.
- **Skip Git-Ignored Files: On / Off** in the Redzone menu (the existing `redzone.respectGitignore` setting, on by default). It applies from the next session.

## [0.1.3]

- Fix: opening or reloading one VS Code window deleted the snapshot files of every other window's running session, which then failed with `ENOENT … .snap` for all files (Keep, Reject and the diff stopped working). A window now removes only the leftovers of processes that no longer exist.

## [0.1.2]

- New command **Reset Log** (Redzone menu, next to Show Log): clears the Redzone output.

- Fix: a tool call that failed (an `Edit` that did not apply, a `Bash` command with a non-zero exit) never closed its activity window, so for up to 30 minutes your own saves of that file could be listed as agent changes. `PostToolUseFailure`, `Interrupt` and `Stop` hooks now end the window, and a file tool's window lasts at most a minute even if nothing reports its end. Projects with older hooks get the new ones added on the next start (restart Claude Code to load them).
- Fix: a save of yours whose file event arrived before the editor's save event, while a `Bash` or MCP call was running, stayed listed as an agent change; it is now taken out of the review as soon as the save is known.
- The log (`[why]`) says why a change is listed: which tool call claimed it, whether that call is still open, and its session.

## [0.1.1]

- New extension icon: a red "R" with a green mark.
- Setup problems are shown instead of failing silently: a red row at the top of the Redzone panel and in the status bar when the hooks are missing or cannot be written, the review session cannot start, Claude Code is not reporting its edits, or Node.js is not found.
- Reviewed files keep their last 5 versions. A version opens as a diff with the file as it is now, and can be restored. A kept deletion or an undone new file keeps what the file was, so it can be brought back.
- The Pending row says how many files wait for review; the Claude session row says how many changes and lines (`7 changes (+312 −87)`).
- A deleted change is named by the removed code (`− oldName();`).
- File rows have file icons, the project row a folder icon, and Kept / Undone marks are coloured.
- No hover tooltips on file and change rows.
- Keep on commit also keeps the deletion of a file that git never had.

## [0.1.0]

Initial release.

- Review of Claude Code changes as inline diffs with Keep / Undo per change, file or session.
- Attribution through Claude Code `PreToolUse` / `PostToolUse` hooks; manual edits, formatters and git are not shown.
- Review tree grouped by git branch and Claude session.
- Send a selection, a change, a file or dragged Explorer items to the Claude Code chat.
- Keep on commit, keyboard shortcuts and configurable review behaviour.
