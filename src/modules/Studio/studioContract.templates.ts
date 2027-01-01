import { cleanText } from '../../lib/cleanText';
import { plural } from '../../lib/duration';

// Contract templates (ADR-0026).
// LEGAL REVIEW PENDING: the wording below, and CONSENT_TEXT, are waiting for a lawyer's review.
// Every contract says "General form, not legal advice" until then.

export type TFieldType = 'text' | 'long' | 'date' | 'money' | 'number';
export type TField = { key: string; label: string; type: TFieldType; required: boolean; max: number };
export type TParties = { creatorName: string; businessName: string | null; clientName: string; clientCompany: string | null };
type TFill = (key: string) => string;
type TTemplate = { key: string; title: string; summary: string; fields: TField[]; sections: (f: TFill, v: TFieldValues) => [heading: string, text: string][] };

export const OWN_PDF = 'OWN_PDF';
export const LEGAL_NOTE = 'General form, not legal advice.';
/** Shown next to the sign button and saved with the signature. */
export const CONSENT_TEXT =
  'I have read this contract and I agree to it. I agree to sign it online, and my typed name is my signature. '
  + 'My name, the time, my IP address and my device are saved as a record of it.';

const BLANK = '________';
/** `3 days`, `1 day`, or a blank line with the plural while the number is missing. */
const count = (v: string | number | undefined, unit: string) => (typeof v === 'number' ? plural(v, unit) : `${BLANK} ${unit}s`);
const MAX_MONEY_CENTS = 99_999_999;

const field = (key: string, label: string, type: TFieldType, required = true, max?: number): TField =>
  ({ key, label, type, required, max: max ?? { text: 160, long: 2000, date: 10, money: MAX_MONEY_CENTS, number: 365 }[type] });

function depositText(f: TFill, v: TFieldValues): string {
  if (!v.depositCents) return '';
  if (v.depositCents === v.feeCents) return ' The full amount is a deposit, due before the shoot.';
  return ` Of this, ${f('depositCents')} is a deposit, due before the shoot.`;
}

const TEMPLATES: TTemplate[] = [
  {
    key: 'CONTENT_SHOOT',
    title: 'Content shoot',
    summary: 'For one shoot: date, place, what you deliver and the price.',
    fields: [
      field('shootDate', 'Shoot date', 'date'),
      field('location', 'Place', 'text'),
      field('deliverables', 'What you deliver', 'long'),
      field('deliveryDate', 'Delivery date', 'date'),
      field('feeCents', 'Price', 'money'),
      field('depositCents', 'Deposit', 'money', false),
      field('cancelDays', 'Days of notice to cancel', 'number'),
      field('usage', 'How the client may use the content', 'long'),
      field('extra', 'Anything else', 'long', false),
    ],
    sections: (f, v) => [
      ['The shoot', `The creator will do a content shoot for the client on ${f('shootDate')} at ${f('location')}.`],
      ['What is delivered', `${f('deliverables')}\nThe creator will deliver this by ${f('deliveryDate')}.`],
      ['Price', `The client will pay ${f('feeCents')}.${depositText(f, v)}`],
      ['Changing or cancelling', `Either side can cancel or ask for a new date by writing to the other at least ${count(v.cancelDays, 'day')} before the shoot. If the client cancels later than that, the creator may keep the deposit, if there is one. If the creator cancels, the creator returns everything the client has paid.`],
      ['Use of the content', `${f('usage')}\nThe creator keeps the copyright unless both sides agree otherwise in writing.`],
    ],
  },
  {
    key: 'USAGE_RIGHTS',
    title: 'Usage rights',
    summary: 'For content that already exists: where and how long the client may use it.',
    fields: [
      field('content', 'Which content', 'long'),
      field('uses', 'Where it may be used', 'long'),
      field('territory', 'Countries', 'text'),
      field('startDate', 'Start date', 'date'),
      field('endDate', 'End date', 'date', false),
      field('feeCents', 'Price', 'money'),
      field('exclusivity', 'Exclusive use (leave empty if not exclusive)', 'text', false),
      field('extra', 'Anything else', 'long', false),
    ],
    sections: (f) => [
      ['The content', f('content')],
      ['Allowed use', `The client may use the content here: ${f('uses')}\nCountries: ${f('territory')}.`],
      ['Time', `The client may use the content from ${f('startDate')}${f('endDate') ? ` until ${f('endDate')}. After that, the client stops using it in new posts and ads` : ', with no end date'}.`],
      ['Price', `The client will pay ${f('feeCents')}. The right to use the content starts when this is paid.`],
      ['Exclusive use', f('exclusivity') || 'This is not exclusive. The creator may also let others use the content.'],
      ['Ownership', 'The creator keeps the copyright. The client may not sell the content or pass it on to others without written permission.'],
    ],
  },
  {
    key: 'RETAINER',
    title: 'Monthly retainer',
    summary: 'For regular work: what you do each month, the monthly price and how to end it.',
    fields: [
      field('startDate', 'Start date', 'date'),
      field('months', 'Number of months (leave empty for no end)', 'number', false, 60),
      field('monthlyWork', 'Work each month', 'long'),
      field('monthlyFeeCents', 'Price per month', 'money'),
      field('payDay', 'Payment day of the month', 'number', true, 28),
      field('noticeDays', 'Days of notice to end it', 'number'),
      field('usage', 'How the client may use the content', 'long'),
      field('extra', 'Anything else', 'long', false),
    ],
    sections: (f, v) => [
      ['Time', `The work starts on ${f('startDate')} and goes on ${f('months') ? `for ${count(v.months, 'month')}` : 'until one side ends it'}.`],
      ['Work each month', f('monthlyWork')],
      ['Price', `The client will pay ${f('monthlyFeeCents')} each month, on day ${f('payDay')} of the month.`],
      ['Ending it', `Either side can end this contract by writing to the other ${count(v.noticeDays, 'day')} before. Work done until then is paid.`],
      ['Use of the content', `${f('usage')}\nThe creator keeps the copyright unless both sides agree otherwise in writing.`],
    ],
  },
];

export const TEMPLATE_KEYS = [OWN_PDF, ...TEMPLATES.map((t) => t.key)] as [string, ...string[]];
export const listTemplates = () => TEMPLATES.map(({ key, title, summary, fields }) => ({ key, title, summary, fields }));
const byKey = (key: string) => TEMPLATES.find((t) => t.key === key);

export type TFieldValues = Record<string, string | number>;

const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

/** Keeps the known fields only. Empty values are left out; a wrong type or size is named in `bad`. */
export function readFields(key: string, raw: Record<string, unknown>): { values: TFieldValues; bad: string[] } {
  const values: TFieldValues = {};
  const bad: string[] = [];
  for (const f of byKey(key)?.fields ?? []) {
    const given = raw[f.key];
    const v = typeof given === 'string' ? cleanText(given, f.type === 'long') : given;
    if (v === undefined || v === null || v === '') continue;
    if (f.type === 'money' || f.type === 'number') {
      const min = f.type === 'number' && f.key !== 'cancelDays' && f.key !== 'noticeDays' ? 1 : 0;
      if (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= f.max) values[f.key] = v;
      else bad.push(f.label);
    } else if (typeof v !== 'string' || v.length > f.max || (f.type === 'date' && !isDay(v))) bad.push(f.label);
    else values[f.key] = v;
  }
  return { values, bad };
}

export const missingFields = (key: string, values: TFieldValues): string[] =>
  (byKey(key)?.fields ?? []).filter((f) => f.required && values[f.key] === undefined).map((f) => f.label);

/** A draft may still miss its price; sending asks for it. */
export const depositTooHigh = (values: TFieldValues): boolean =>
  typeof values.depositCents === 'number' && typeof values.feeCents === 'number' && values.depositCents > values.feeCents;

const money = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (v: string) => new Date(v).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });

/** The full contract text. Required fields without a value show as a blank line, so a draft can be read too. */
export function buildText(key: string, title: string, values: TFieldValues, p: TParties): string {
  const t = byKey(key);
  if (!t) return '';
  const fill: TFill = (k) => {
    const f = t.fields.find((x) => x.key === k);
    const v = values[k];
    if (v === undefined || !f) return f?.required ? BLANK : '';
    if (f.type === 'money') return money(Number(v));
    return f.type === 'date' ? day(String(v)) : String(v);
  };
  const sections = t.sections(fill, values);
  if (fill('extra')) sections.push(['Also agreed', fill('extra')]);
  const party = (name: string, company: string | null) => (company && company !== name ? `${name}, ${company}` : name);
  return [
    title,
    `Creator: ${party(p.creatorName, p.businessName)}\nClient: ${party(p.clientName, p.clientCompany)}`,
    ...sections.map(([heading, text], i) => `${i + 1}. ${heading}\n${text}`),
    LEGAL_NOTE,
  ].join('\n\n');
}
