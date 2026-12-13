/**
 * Strips private data from text before it goes to an AI provider (ADR-0017): emails, phone numbers,
 * card-like numbers, links, social handles, street addresses and payment / ID-check ids.
 * Dates and times in ISO form are kept so timelines still make sense.
 */

const TLDS = 'com|net|org|io|co|me|app|ly|gg|xyz|info|biz|us|uk|ca|tv|link|site|online|store|dev|ai|page|shop|live|fm|to';

const ISO_DATE = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;

// Stripe (pi_, ch_, cus_, acct_ ...) and Persona (inq_, ver_, gov_ ...) style ids.
const VENDOR_ID = /\b(?:pi|ch|cus|acct|pm|seti|re|tr|po|in|sub|price|prod|evt|txn|src|card|ba|cs|py|inq|ver|gov|doc|sel|acc)_[A-Za-z0-9]{6,}\b/g;

const EMAIL = new RegExp(
  `[a-z0-9._%+-]+\\s*(?:@|\\(\\s*at\\s*\\)|\\[\\s*at\\s*\\])\\s*[a-z0-9-]+(?:\\s*(?:\\.|\\(\\s*dot\\s*\\)|\\[\\s*dot\\s*\\])\\s*[a-z0-9-]+)+`,
  'gi',
);

const URL = new RegExp(
  `(?:https?:\\/\\/|www\\.)\\S+|\\b[a-z0-9-]{2,}(?:\\.[a-z0-9-]{2,})*\\.(?:${TLDS})\\b(?:\\/\\S*)?`,
  'gi',
);

const APPS = 'instagram|insta|ig|snapchat|snap|tiktok|telegram|whatsapp|signal|wechat|kik|discord|facebook|fb|twitter|venmo|cash\\s?app|cashapp|paypal|zelle';
const APP_HANDLE = new RegExp(`\\b(${APPS})\\b(?:\\s*(?:is|:|-|at)\\s*@?|\\s+@)[a-z0-9_.$]{2,}`, 'gi');
const HANDLE = /(^|[^a-z0-9_.])@[a-z0-9_][a-z0-9_.]{1,}/gi;

const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;
const PHONE = /\+?\(?\d[\d\s().\-_*]{5,}\d/g;

// Capitalised street names with any common suffix ("12 Oak Ct"), or any words with a clear suffix ("12 oak street").
const CAP_SUFFIX = 'Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Place|Pl|Way|Terrace|Ter|Parkway|Pkwy|Highway|Hwy|Square|Sq|Circle|Cir';
const ADDRESS_CAP = new RegExp(`\\b\\d{1,6}[A-Za-z]?\\s+(?:[A-Z0-9][A-Za-z0-9.'-]*\\s+){1,4}(?:${CAP_SUFFIX})\\b\\.?`, 'g');
const ADDRESS_WORD = new RegExp(
  `\\b\\d{1,6}[a-z]?\\s+(?:[a-z0-9.'-]+\\s+){1,4}(?:street|avenue|road|boulevard|blvd|lane|drive|parkway|highway|terrace)\\b`,
  'gi',
);
const UNIT = /\b(?:apt|apartment|unit|suite|ste)\.?\s*#?\s*\d[a-z0-9-]*\b/gi;

function luhnLike(digits: string): boolean {
  return digits.length >= 13 && digits.length <= 19;
}

export function redact(input: string | null | undefined): string {
  if (!input) return '';
  let s = input.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '');

  // Keep ISO dates and times out of the number rules.
  const kept: string[] = [];
  s = s.replace(ISO_DATE, (m) => {
    kept.push(m);
    return `\uE000${kept.length - 1}\uE000`;
  });

  s = s
    .replace(VENDOR_ID, '[id]')
    .replace(EMAIL, '[email]')
    .replace(URL, '[link]')
    .replace(APP_HANDLE, (_m, app: string) => `${app} [handle]`)
    .replace(HANDLE, (_m, pre: string) => `${pre}[handle]`)
    .replace(ADDRESS_CAP, '[address]')
    .replace(ADDRESS_WORD, '[address]')
    .replace(UNIT, '[address]')
    .replace(CARD, (m) => (luhnLike(m.replace(/\D/g, '')) ? '[card]' : m))
    .replace(PHONE, (m) => (m.replace(/\D/g, '').length >= 7 ? '[phone]' : m));

  return s.replace(/\uE000(\d+)\uE000/g, (_m, i: string) => kept[Number(i)]);
}
