# Contributing

```sh
npm install
npm run compile            # typecheck + bundle with esbuild
npm run watch              # bundle on change
npm test                   # unit tests (vitest)
npm run test:integration   # integration tests in the VS Code host
npm run package            # build redzone-<version>.vsix
```

Press `F5` in VS Code to launch an Extension Development Host.

```
src/
  core/        session, snapshots, attribution, review state
  agent/       Claude Code hook script, installer, event tail
  diff/        diff engine and hunk model
  editors/     decorations, code lenses, diff editor integration
  providers/   review tree, drag and drop
  commands/    command handlers
  watchers/    workspace and git watchers
test/          unit/ and integration/
```
