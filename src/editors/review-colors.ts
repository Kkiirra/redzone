/**
 * Fixed colours for additions and removals, the same whatever the colour theme says. The built-in diff
 * editor takes its colours from theme tokens, so package.json ships the same values as defaults for
 * those tokens (contributes.configurationDefaults); the extension's own markers use them directly.
 */
export const ADDED = '#2ea043';
export const REMOVED = '#f85149';
export const ADDED_FILL = 'rgba(46, 160, 67, 0.18)';
