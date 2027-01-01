/** "Jan 29, 2027": a day in a text. UTC, because the server does not know the reader's zone; see dayNote. */
export const dayText = (d: Date): string => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** "Fri, Jan 29, 2027, 9:30 AM UTC": a moment in a text. */
export const momentText = (d: Date): string =>
  // Newer Node versions put a narrow space before AM and PM; a plain one is safe in every push and email.
  `${d.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).replace(/\s/g, ' ')} UTC`;

/** Like timeNote, for a text that names only a day: the app shows that day in the phone's own zone and style. */
export const dayNote = (at: Date, text: string) => ({ when: { at: at.toISOString(), text, dateOnly: true } });
