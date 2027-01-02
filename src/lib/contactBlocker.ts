// R8 contact blocker. Pure function, runs on the server for chat, booking notes, bios,
// names and review replies. See docs/01-discovery/05-business-rules.md (R8).

export type ContactReason = 'phone' | 'email' | 'url' | 'handle' | 'app' | 'off_app_phrase';

export type ContactCheck = { blocked: boolean; reasons: ContactReason[] };

/** The refusal, naming the place the text was written for, like "in your profile". */
export const contactBlocked = (where: string) => `Keep it in the app. Contact details and outside payments are not allowed ${where}.`;
/** Chat only. Every other text names its own place. */
export const CONTACT_BLOCKED_MESSAGE = contactBlocked('in messages');

const TLDS =
  'com|net|org|io|co|me|app|ly|gg|xyz|info|biz|us|uk|ca|tv|link|site|online|store|dev|ai|page|shop|live|fm|to';

const DIGIT_WORDS: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5',
  six: '6', seven: '7', eight: '8', nine: '9',
};

const APP_NAMES = [
  'venmo', 'cash\\s?app', 'cashapp', 'zelle', 'paypal', 'whats\\s?app', 'telegram', 'instagram',
  'insta', 'ig', 'snapchat', 'signal\\s+app', 'on\\s+signal', 'wechat', 'we\\s+chat', 'kik',
  'discord', 'messenger', 'facebook', 'gmail', 'hotmail', 'yahoo\\s?mail', 'icloud', 'crypto',
  'bitcoin', 'btc', 'ethereum', 'bank\\s+transfer', 'wire\\s+transfer', 'apple\\s?pay',
  'google\\s?pay', 'my\\s+snap', 'snap\\s+me', 'add\\s+me\\s+on\\s+snap',
];

const OFF_APP_PHRASES = [
  'text\\s+me', 'call\\s+me', 'dm\\s+me', 'pm\\s+me', 'email\\s+me', 'e-?mail\\s+me',
  'message\\s+me\\s+(on|at)', 'whats?\\s+your\\s+(number|email|insta|ig|handle)',
  'pay\\s+(you\\s+)?(in\\s+)?cash', 'cash\\s+in\\s+hand', 'pay\\s+(me\\s+)?directly',
  'outside\\s+(of\\s+)?(the\\s+)?app', 'off\\s+(of\\s+)?(the\\s+)?(app|platform)',
  'out\\s+of\\s+(the\\s+)?app', 'skip\\s+(the\\s+)?(app|fees?)', 'avoid\\s+(the\\s+)?fees?',
  'my\\s+(phone\\s+)?(number|email|e-?mail|whatsapp|insta|handle)\\b',
  'reach\\s+me\\s+(at|on)', 'contact\\s+me\\s+(at|on)', 'hit\\s+me\\s+up\\s+(on|at)',
  'find\\s+me\\s+on', 'follow\\s+me\\s+on', 'add\\s+me\\s+on', 'cash\\s+only',
];

const appRe = new RegExp(`(?:^|[^a-z0-9])(?:${APP_NAMES.join('|')})(?![a-z0-9])`, 'i');
const phraseRe = new RegExp(`(?:^|[^a-z0-9])(?:${OFF_APP_PHRASES.join('|')})`, 'i');
const emailRe = new RegExp(
  `[a-z0-9._%+-]+\\s*(?:@|\\(\\s*at\\s*\\)|\\[\\s*at\\s*\\]|\\s+at\\s+)\\s*[a-z0-9-]+\\s*(?:\\.|\\(\\s*dot\\s*\\)|\\[\\s*dot\\s*\\]|\\s+dot\\s+)\\s*(?:${TLDS})\\b`,
  'i',
);
const urlRe = new RegExp(
  `(?:https?:\\/\\/|www\\.|(?:^|[^a-z0-9@])[a-z0-9-]{2,}\\s?(?:\\.|\\(\\s*dot\\s*\\)|\\s+dot\\s+)\\s?(?:${TLDS})(?![a-z0-9]))`,
  'i',
);
const handleRe = /(?:^|[\s(,;:])@[a-z0-9_][a-z0-9_.]{1,}/i;

/** Remove things that look like digits but are not phone numbers: money, dates, times. */
function stripNonPhoneNumbers(s: string): string {
  return s
    .replace(/[$£€]\s?\d[\d,.]*\s?(?:k|usd|dollars?)?/gi, ' ')
    .replace(/\b\d[\d,.]*\s?(?:usd|dollars?|bucks)\b/gi, ' ')
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, ' ')
    .replace(/\b\d{1,2}[/.]\d{1,2}[/.]\d{2,4}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:am|pm)?\b/gi, ' ')
    .replace(/\b\d{1,2}\s?(?:am|pm)\b/gi, ' ');
}

function hasPhone(text: string): boolean {
  const cleaned = stripNonPhoneNumbers(text);
  const wordRe = new RegExp(`\\b(${Object.keys(DIGIT_WORDS).join('|')})\\b`, 'gi');
  const asDigits = cleaned.replace(wordRe, (w) => ` ${DIGIT_WORDS[w.toLowerCase()]} `);
  // digits separated only by spaces, dots, dashes, brackets (optionally a leading +)
  const runRe = /\+?\d(?:[\s.\-()_*]*\d)+/g;
  for (const m of asDigits.matchAll(runRe)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 7) return true;
  }
  return false;
}

function normalize(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '')
    .replace(/[“”]/g, '"');
}

export function checkContact(input: string | null | undefined): ContactCheck {
  const text = normalize(input ?? '');
  const reasons: ContactReason[] = [];
  if (!text.trim()) return { blocked: false, reasons };

  if (hasPhone(text)) reasons.push('phone');
  if (emailRe.test(text)) reasons.push('email');
  if (urlRe.test(text) && !reasons.includes('email')) reasons.push('url');
  else if (urlRe.test(text) && /https?:\/\/|www\./i.test(text)) reasons.push('url');
  if (handleRe.test(text.replace(emailRe, ' '))) reasons.push('handle');
  if (appRe.test(text)) reasons.push('app');
  if (phraseRe.test(text)) reasons.push('off_app_phrase');

  return { blocked: reasons.length > 0, reasons };
}

/** Throws-free helper for other modules: first failing field name, or null. */
export function firstBlockedField(fields: Record<string, string | null | undefined>): string | null {
  for (const [name, value] of Object.entries(fields)) {
    if (checkContact(value).blocked) return name;
  }
  return null;
}
