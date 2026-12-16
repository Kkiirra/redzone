/**
 * The @-mention text Claude Code understands: `@src/a.ts`, `@src/a.ts#5` or `@src/a.ts#5-10` (1-based,
 * inclusive lines). Same rules as Claude Code's own "Insert @-Mention": a path containing `#` or `"`
 * cannot be written (it would be read as a different mention), so there is no text for it.
 */
export function formatMention(rel: string, lines?: { start: number; end: number }): string | undefined {
  if (!rel || rel.includes('#') || rel.includes('"')) return undefined;
  if (!lines) return `@${rel}`;
  const start = Math.max(1, Math.floor(Math.min(lines.start, lines.end)));
  const end = Math.max(start, Math.floor(Math.max(lines.start, lines.end)));
  return start === end ? `@${rel}#${start}` : `@${rel}#${start}-${end}`;
}

/** The "Send to Claude" button over a selection needs at least this many characters (not counting the edges). */
export const MIN_SELECTION_CHARS = 10;

/** A selection big enough to offer the button: a double-click on a word or a slip of the mouse is not. */
export function worthSending(selectedText: string): boolean {
  return selectedText.trim().length >= MIN_SELECTION_CHARS;
}

/**
 * Lines of a selection (0-based positions): a selection that ends at column 0 of a line does not include
 * that line, except when it is a single empty line.
 */
export function selectionLines(
  start: { line: number },
  end: { line: number; character: number },
): { start: number; end: number } {
  const last = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
  return { start: start.line + 1, end: last + 1 };
}
