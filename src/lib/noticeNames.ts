// Booking notices name the other person: "Maya accepted your booking". The texts themselves are written for
// "your creator" or "the client", so a notice without a known name still reads well.

export type TNoticeSide = 'client' | 'creator';
type TText = { title: string; body: string };

/** "Maya" for "Maya Torres". A longer or unusual name, such as that of a studio, stays whole. */
export function shortName(name: string | null | undefined): string | null {
  const whole = name?.trim().replace(/\s+/g, ' ');
  if (!whole) return null;
  const words = whole.split(' ');
  return words.length === 2 && !/^(the|a|an)$/i.test(words[0]) ? words[0] : whole;
}

const TITLES: Partial<Record<string, (name: string) => string>> = {
  'Booking accepted': (n) => `${n} accepted your booking`,
  Delivered: (n) => `${n} delivered your files`,
  'New version delivered': (n) => `${n} sent a new version`,
  'New booking request': (n) => `${n} sent a booking request`,
  'A client wants you now': (n) => `${n} wants you now`,
  'Change requested': (n) => `${n} asked for a change`,
  'More time accepted': (n) => `${n} accepted more time`,
  'More time declined': (n) => `${n} declined more time`,
  'New time proposed': (n) => `${n} proposed a new time`,
  'New time accepted': (n) => `${n} accepted the new time`,
  'New time declined': (n) => `${n} declined the new time`,
  'New time withdrawn': (n) => `${n} withdrew the new time`,
  'New review': (n) => `${n} left you a review`,
  'Reply to your review': (n) => `${n} replied to your review`,
};

/** What the new title already says is left out of the body. */
const SAID: [RegExp, string][] = [
  [/^Your creator accepted and arrives in about /, 'Arrives in about '],
  [/^Your (creator|client) (accepted|declined|sent a new version)\. /, ''],
  [/^(New request for right now|You have a new booking request)\. /, ''],
  [/^A new time was proposed: /, 'New time: '],
  [/^The request for a new time was withdrawn\.$/, 'The booking keeps its original time.'],
  [/^The person you reviewed replied\.$/, 'Open Makora to read it.'],
];

const OTHER: Record<TNoticeSide, RegExp> = { client: /\b(?:your|the) creator\b/gi, creator: /\b(?:your|the) client\b/gi };

/** The text for `side`, with the name of the other person in it. Unchanged without a name. */
export function withName(text: TText, side: TNoticeSide, name: string | null | undefined): TText {
  const who = shortName(name);
  if (!who) return text;
  const titled = TITLES[text.title];
  const body = titled ? SAID.reduce((s, [said, rest]) => s.replace(said, rest), text.body) : text.body;
  const named = (s: string) => s.replace(OTHER[side], () => who);
  return { title: titled ? titled(who) : named(text.title), body: named(body) };
}
