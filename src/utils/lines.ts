export const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

/** Split text into lines, keeping each line terminator (\n or \r\n) so that join('') round-trips exactly. */
export function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}
