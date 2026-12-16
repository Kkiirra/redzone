const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "14:32:05": always 24-hour, whatever the system locale. */
export function formatTime(at: number): string {
  const d = new Date(at);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** "14:32:05" for today, "Dec 11, 14:32:05" for another day. */
export function formatTimeOrDate(at: number, now = Date.now()): string {
  const d = new Date(at);
  return d.toDateString() === new Date(now).toDateString() ? formatTime(at) : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${formatTime(at)}`;
}
