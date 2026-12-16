/** "+3 −2"; a side with no lines is left out, so nothing at all for a change with neither. */
export function lineStats(additions: number, deletions: number): string {
  return [additions ? `+${additions}` : '', deletions ? `−${deletions}` : ''].filter(Boolean).join(' ');
}

/** The same for many files at once: the whole of what is waiting for review. */
export function totalLineStats(files: { additions: number; deletions: number }[]): string {
  return lineStats(
    files.reduce((sum, f) => sum + f.additions, 0),
    files.reduce((sum, f) => sum + f.deletions, 0),
  );
}
