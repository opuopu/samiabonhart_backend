export const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** Exact length in words: 45 -> "45 minutes", 60 -> "1 hour", 90 -> "90 minutes", 720 -> "12 hours". */
export function fmtMinutes(minutes: number): string {
  return minutes >= 60 && minutes % 60 === 0 ? plural(minutes / 60, 'hour') : plural(minutes, 'minute');
}

/** Time left in words for a notification. Two hours or more is rounded down to half an hour (5 minutes of slack for delays). */
export function fmtTimeLeft(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return fmtMinutes(minutes);
  return plural(Math.floor((minutes + 5) / 30) / 2, 'hour');
}
