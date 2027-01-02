import { cleanText } from '../../lib/cleanText';
import { plural } from '../../lib/duration';
import { toPrintable } from './studioContract.pdf';

// Contract templates (ADR-0026). The wording is the client's final text: change it only when they send a new one.

export type TFieldType = 'text' | 'long' | 'date' | 'money' | 'number' | 'choice';
export type TOption = { value: string; label: string };
export type TField = {
  key: string; label: string; type: TFieldType; required: boolean; max: number;
  options?: TOption[]; default?: string | number; hint?: string;
  /** A number that may have up to two decimals, like 1.5. */
  decimals?: true;
};
export type TFieldValues = Record<string, string | number>;
export type TParties = { creatorName: string; businessName: string | null; clientName: string; clientCompany: string | null };
/** `fill` marks what was filled in, drawn underlined. */
export type TRun = { text: string; fill: boolean };
export type TClause = { n: number; heading: string; runs: TRun[] };
export type TDocument = { number: string; title: string; notice: string; clauses: TClause[] };
type TSection = [heading: string, runs: TRun[]];
type TTemplate = {
  key: string; title: string; summary: string; fields: TField[];
  /** The client may tick "no portfolio use" when signing. */
  portfolio: boolean;
  sections: (x: TFillers, v: TFieldValues) => TSection[];
};

export const OWN_PDF = 'OWN_PDF';
export const LEGAL_NOTE =
  'This is a general form, not legal advice. Makora provides the tool to create and sign this document. '
  + 'Makora is not a party to this agreement and is not responsible for it. Each side should read it and get their own advice if they need it.';
/** What both sides agree to, saved with each signature. */
export const CONSENT_TEXT =
  'I have read this agreement. I agree to sign it electronically. I understand that typing my full name below is my legal signature '
  + 'and has the same effect as signing on paper. I can download a copy.';
export const CONSENT_SHORT = 'I agree to sign electronically. Typing my name is my legal signature.';
/** For contracts sent before the creator signed too: their client still agrees to the text they were sent with. */
export const OLD_CONSENT_TEXT =
  'I have read this contract and I agree to it. I agree to sign it online, and my typed name is my signature. '
  + 'My name, the time, my IP address and my device are saved as a record of it.';
/** Stands in the text where the client's choice goes. The PDF draws it as a box. */
export const TICK_BOX = '[ ]';

const BLANK = '________';
const MAX_MONEY_CENTS = 99_999_999;

// ----- fields -----

const MAX = { text: 160, long: 2000, date: 10, money: MAX_MONEY_CENTS, number: 365, choice: 40 };
const field = (key: string, label: string, type: TFieldType, extra: Partial<TField> = {}): TField =>
  ({ key, label, type, required: true, max: MAX[type], ...extra });
const choice = (key: string, label: string, options: [value: string, label: string][]): TField =>
  field(key, label, 'choice', { options: options.map(([value, text]) => ({ value, label: text })), default: options[0][0] });

const LICENCE = choice('licenceType', 'Type of licence', [['NON_EXCLUSIVE', 'non-exclusive'], ['EXCLUSIVE', 'exclusive']]);
const LATE_FEE = field('lateFeePercent', 'Late fee per month (%)', 'number', { required: false, max: 100, decimals: true, hint: 'Leave empty for no late fee.' });
const STATE = field('governingState', 'Your state', 'text', { max: 80, hint: 'Its laws apply to this agreement. For example Florida.' });
const PURPOSES = field('purposes', 'What the client may use the work for', 'long', { hint: "For example Client's website and social media." });
const TERRITORY = field('territory', 'Where it may be used', 'text', { hint: 'For example the United States, or worldwide.' });
const TERM = field('term', 'For how long', 'text', { hint: 'For example 12 months.' });
const ROUNDS = field('revisionRounds', 'Rounds of revisions', 'number', { max: 50, default: 2 });

// ----- text -----

const money = (cents: number) =>
  `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const day = (v: string) => new Date(v).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });

const filled = (text: string): TRun[] => [{ text, fill: true }];

/** Joins text and filled values. Empty parts disappear, and a value ending in "." does not get a second one. */
function c(strings: TemplateStringsArray, ...parts: TRun[][]): TRun[] {
  const out: TRun[] = [];
  const add = (r: TRun) => {
    const last = out[out.length - 1];
    // "... the kitchen team." in the middle of a sentence: no full stop before the comma.
    if (last?.fill && !r.fill && r.text.startsWith(',')) last.text = last.text.replace(/(?<!\.)\.$/, '');
    const text = last?.fill && !r.fill && last.text.endsWith('.') && r.text.startsWith('.') ? r.text.slice(1) : r.text;
    if (!text) return;
    if (last && !last.fill && !r.fill) last.text += text;
    else out.push({ text, fill: r.fill });
  };
  strings.forEach((text, i) => {
    add({ text, fill: false });
    parts[i]?.forEach(add);
  });
  return out;
}

function fillers(t: TTemplate, v: TFieldValues, p: TParties, madeOn: string) {
  const show = (key: string): string | null => {
    const f = t.fields.find((x) => x.key === key);
    const value = v[key];
    if (!f || value === undefined) return null;
    if (f.type === 'money') return money(Number(value));
    if (f.type === 'date') return day(String(value));
    if (f.type === 'choice') return f.options?.find((o) => o.value === value)?.label ?? null;
    // Inside a sentence: a line break would look like the start of another clause.
    return String(value).replace(/\s+/g, ' ').trim();
  };
  const party = (name: string, company: string | null) => filled(company && company !== name ? `${name} (${company})` : name);
  return {
    date: filled(day(madeOn)),
    creator: party(p.creatorName, p.businessName),
    client: party(p.clientName, p.clientCompany),
    /** The value, or a blank line while a draft misses it. */
    f: (key: string) => filled(show(key) ?? BLANK),
    /** A phrase that is there only when its field is filled in. */
    opt: (key: string, phrase: (value: TRun[]) => TRun[]) => {
      const s = show(key);
      return s ? phrase(filled(s)) : [];
    },
    /** The word after a number: 1 round, 2 rounds. */
    unit: (key: string, word: string): TRun[] => [{ text: v[key] === 1 ? word : `${word}s`, fill: false }],
    /** a non-exclusive / an exclusive */
    licence: c`${[{ text: v.licenceType === 'EXCLUSIVE' ? 'an ' : 'a ', fill: false }]}${filled(show('licenceType') ?? BLANK)} licence`,
    /** in the United States / worldwide */
    territory: /^world ?wide\.?$/i.test(show('territory') ?? '') ? filled('worldwide') : c`in ${filled(show('territory') ?? BLANK)}`,
    lateFee: show('lateFeePercent') ? c` Late amounts may carry a late fee of ${filled(`${show('lateFeePercent')}%`)} per month.` : [],
  };
}
type TFillers = ReturnType<typeof fillers>;

const isFullDeposit = (v: TFieldValues) => !!v.depositCents && v.depositCents === v.feeCents;

function depositText(v: TFieldValues): TRun[] {
  if (!v.depositCents) return [];
  const percent = v.feeCents ? (Number(v.depositCents) * 100) / Number(v.feeCents) : NaN;
  const amount = money(Number(v.depositCents));
  return c` A deposit of ${filled(Number.isInteger(percent) ? `${percent}% (${amount})` : amount)} is due on signing.`;
}

/** In all three templates, between their own clauses and the signatures, so their own numbers stay as written. */
const sharedClauses = (x: TFillers): TSection[] => [
  ['Independent contractor', c`Creator is an independent contractor. Nothing in this agreement creates an employment, partnership or agency relationship.`],
  ['Entire agreement', c`This agreement is the whole agreement between the parties about this work. Changes must be in writing and agreed by both parties, including by signing a new version in Makora Studio.`],
  ['Electronic signature and copies', c`The parties agree this agreement may be signed electronically and that an electronic signature and a signed PDF copy are as valid as a paper original.`],
  ['Governing law', c`This agreement is governed by the laws of ${x.f('governingState')}, without regard to conflict of law rules.`],
  ['Limit of liability', c`Neither party is liable to the other for indirect or consequential damages. Each party's total liability under this agreement is limited to the fees paid or payable for the work.`],
  ['Confidentiality', c`Each party will keep the other's non-public business information private and use it only for this work.`],
  ['Signatures', c`This agreement is signed electronically by both parties through Makora Studio.`],
];

const TEMPLATES: TTemplate[] = [
  {
    key: 'CONTENT_SHOOT',
    title: 'Content Shoot Agreement',
    summary: 'For one shoot: date, place, what you deliver and the price.',
    portfolio: true,
    fields: [
      field('services', 'The shoot or content', 'long', { hint: 'For example a product and brand shoot for the spring menu.' }),
      field('shootDate', 'Shoot date', 'date'),
      field('location', 'Place', 'text'),
      field('startTime', 'Start time', 'text', { required: false, max: 40, hint: 'For example 1:00 PM.' }),
      field('hours', 'Number of hours', 'number', { required: false, decimals: true }),
      field('deliverables', 'What you deliver', 'long', { hint: 'For example 10 edited photos or 2 edited videos.' }),
      field('format', 'File format', 'text', { required: false, hint: 'For example JPG and MP4.' }),
      field('deliveryDate', 'Delivery date', 'date'),
      field('deliveryMethod', 'How you deliver', 'text', { required: false, default: 'a Makora Studio download link' }),
      ROUNDS,
      field('revisionDays', 'Days to ask for a revision', 'number', { default: 5 }),
      field('extraRevisionRate', 'Price of extra revisions', 'text', { required: false, hint: 'For example $60 per extra round.' }),
      field('feeCents', 'Price', 'money'),
      field('depositCents', 'Deposit', 'money', { required: false }),
      field('balanceDate', 'Balance due by', 'date'),
      LATE_FEE,
      field('cancelHours', 'Hours of notice to cancel', 'number', { max: 720, default: 48 }),
      LICENCE,
      PURPOSES,
      TERRITORY,
      TERM,
      choice('copyright', 'Copyright', [['CREATOR', 'copyright stays with Creator'], ['CLIENT', 'copyright transfers to Client on full payment']]),
      field('releases', 'Releases you will get', 'long', { required: false, hint: 'Leave empty for none.' }),
      STATE,
    ],
    sections: (x, v) => [
      ['Parties', c`This agreement is made on ${x.date} between ${x.creator} ("Creator") and ${x.client} ("Client").`],
      ['Services', c`Creator will provide the following services: ${x.f('services')}, on ${x.f('shootDate')} at ${x.f('location')}${x.opt('startTime', (s) => c` starting at ${s}`)}${x.opt('hours', (s) => c` for up to ${s} ${x.unit('hours', 'hour')}`)}.`],
      ['Deliverables', c`Creator will deliver: ${x.f('deliverables')}${x.opt('format', (s) => c`, in ${s}`)}, by ${x.f('deliveryDate')}${x.opt('deliveryMethod', (s) => c`, through ${s}`)}.`],
      ['Revisions', c`The fee includes ${x.f('revisionRounds')} ${x.unit('revisionRounds', 'round')} of revisions to the delivered work. Each round must be requested in writing within ${x.f('revisionDays')} ${x.unit('revisionDays', 'day')} of delivery.${x.opt('extraRevisionRate', (s) => c` Extra revisions are charged at ${s}.`)}`],
      ['Client responsibilities', c`Client will provide access, information, permissions and materials needed for the shoot, and will be available for approvals. Delays caused by Client may move the delivery date.`],
      ['Fee and payment', c`The total fee is ${x.f('feeCents')}.${depositText(v)}${isFullDeposit(v) ? [] : c` The balance is due by ${x.f('balanceDate')}.`} Payment is by invoice sent through Makora Studio.${x.lateFee}`],
      ['Cancellation and rescheduling', c`If Client cancels or reschedules less than ${x.f('cancelHours')} ${x.unit('cancelHours', 'hour')} before the shoot, the deposit is not refunded. If Creator cancels, Creator will refund all amounts paid or offer a new date Client accepts. Weather or safety problems may be rescheduled by either party at no charge.`],
      ['Ownership and use', c`Creator owns the work until Client has paid in full. When Client has paid in full, Creator gives Client ${x.licence} to use the delivered work for ${x.f('purposes')}, ${x.territory}, for ${x.f('term')}. Creator keeps the copyright unless this agreement says the copyright is transferred: ${x.f('copyright')}.`],
      ['Portfolio', c`Creator may show the work in Creator's portfolio and on social media unless Client ticks this box: [ ] Client does not allow portfolio use.`],
      ['People, places and third-party material', c`Client is responsible for getting permission from any people, properties, logos, music or other third-party material Client asks to be included. Creator will obtain releases only if listed here: ${v.releases ? x.f('releases') : filled('none')}.`],
      ['Warranty', c`Creator will perform the services in a professional manner. Creator does not promise any business result from the content.`],
      ...sharedClauses(x),
    ],
  },
  {
    key: 'USAGE_RIGHTS',
    title: 'Usage Rights and Licensing Agreement',
    summary: 'For content that already exists: where and how long the client may use it.',
    portfolio: false,
    fields: [
      field('content', 'Which content', 'long', { hint: 'Title or description of the photos, videos or other content.' }),
      field('deliveredDate', 'Delivered on', 'date', { required: false }),
      LICENCE,
      field('uses', 'Media and platforms', 'long', { hint: 'For example websites, social media, email, print, paid ads, packaging.' }),
      TERRITORY,
      TERM,
      field('startDate', 'Start date', 'date'),
      field('feeCents', 'Price', 'money'),
      choice('feePeriod', 'How often it is paid', [['ONE_TIME', 'one time'], ['PER_YEAR', 'per year']]),
      field('renewalFee', 'Renewal fee', 'text', { default: 'to be agreed', hint: 'An amount, or "to be agreed".' }),
      choice('paidAds', 'Paid advertising', [['NOT_INCLUDED', 'Paid advertising is not included'], ['INCLUDED', 'Paid advertising is included']]),
      field('sublicensee', 'Agency or partner who may also use it', 'text', { required: false, hint: 'Leave empty for none.' }),
      field('aiPermission', 'Permission for AI use', 'long', { required: false, hint: 'Leave empty for none.' }),
      field('creditWording', 'Credit wording', 'text', { required: false, hint: 'For example Photo by Maya Torres.' }),
      choice('creditRequired', 'Credit', [['REQUIRED', 'Credit is required'], ['NOT_REQUIRED', 'Credit is not required']]),
      field('paymentGraceDays', 'Days to pay after a written notice', 'number', { default: 14 }),
      STATE,
    ],
    sections: (x, v) => [
      ['Parties', c`This agreement is made on ${x.date} between ${x.creator} ("Creator") and ${x.client} ("Licensee").`],
      ['Licensed work', c`Creator licenses the following work: ${x.f('content')}${x.opt('deliveredDate', (s) => c`, delivered on ${s}`)} (the "Work").`],
      ['Licence', c`Creator grants Licensee ${x.licence} to use the Work on these media and platforms only: ${x.f('uses')}.`],
      ['Territory and term', c`The licence covers ${x.f('territory')} for ${x.f('term')} starting ${x.f('startDate')}. After the term ends, Licensee must stop using the Work unless the parties agree to renew.`],
      ['Fee', c`Licensee will pay ${x.f('feeCents')} ${x.f('feePeriod')}. Renewal fee: ${x.f('renewalFee')}. Payment is by invoice sent through Makora Studio.`],
      ['Paid advertising', c`Use in paid advertising is allowed only if it is listed in clause 3. ${x.f('paidAds')}.`],
      ['No resale, no sublicense', c`Licensee may not sell, transfer or sublicense the Work${x.opt('sublicensee', (s) => c`, except to ${s}`)}. Licensee may make reasonable edits for size, crop and format. Other changes need Creator's written permission.`],
      ['AI and data', c`Licensee may not use the Work to train or improve any artificial intelligence system, or upload it to a service that does, unless this clause says so: ${v.aiPermission ? x.f('aiPermission') : filled('none')}.`],
      ['Credit', c`Licensee will credit Creator${x.opt('creditWording', (s) => c` as ${s}`)} where practical. ${x.f('creditRequired')}.`],
      ['Ownership', c`Creator keeps the copyright in the Work. Licensee receives only the rights stated here.`],
      ['Third-party elements', c`Creator is not responsible for third-party elements (music, logos, products, people) that Licensee supplied or asked to include.`],
      ['Ending the licence', c`Creator may end the licence if Licensee does not pay within ${x.f('paymentGraceDays')} ${x.unit('paymentGraceDays', 'day')} after written notice, or uses the Work outside the licence. Licensee must then stop using the Work.`],
      ...sharedClauses(x),
    ],
  },
  {
    key: 'RETAINER',
    title: 'Monthly Retainer Agreement',
    summary: 'For regular work: what you do each month, the monthly price and how to end it.',
    portfolio: true,
    fields: [
      field('monthlyWork', 'Work each month', 'long', { hint: 'For example 8 short videos, 20 edited photos and 1 strategy call.' }),
      field('monthlyFeeCents', 'Price per month', 'money'),
      field('invoiceDay', 'Invoice day of the month', 'number', { max: 28 }),
      field('dueDays', 'Days to pay an invoice', 'number', { default: 7 }),
      LATE_FEE,
      field('startDate', 'Start date', 'date'),
      field('minimumMonths', 'Minimum term in months', 'number', { required: false, max: 60, default: 3, hint: 'Leave empty for no minimum term.' }),
      choice('unusedWork', 'Unused work', [['NO_ROLL_OVER', 'does not roll over'], ['ROLL_OVER', 'rolls over for one month']]),
      ROUNDS,
      field('replyDays', 'Business days for you to reply', 'number', { max: 60, default: 2 }),
      field('feedbackDays', 'Business days for client feedback', 'number', { max: 60, default: 3 }),
      LICENCE,
      PURPOSES,
      TERRITORY,
      TERM,
      field('noticeDays', 'Days of notice to end it', 'number', { default: 30 }),
      field('pauseDays', 'Longest pause in days', 'number', { default: 30 }),
      STATE,
    ],
    sections: (x, v) => [
      ['Parties', c`This agreement is made on ${x.date} between ${x.creator} ("Creator") and ${x.client} ("Client").`],
      ['Services each month', c`Creator will provide up to: ${x.f('monthlyWork')} each month (the "Monthly Work").`],
      ['Fee', c`Client will pay ${x.f('monthlyFeeCents')} per month. An invoice is sent on day ${x.f('invoiceDay')} of each month through Makora Studio and is due within ${x.f('dueDays')} ${x.unit('dueDays', 'day')}.${x.lateFee}`],
      ['Term and renewal', c`This agreement starts on ${x.f('startDate')} and continues month to month until ended under clause 9.${v.minimumMonths ? c` Minimum term: ${filled(plural(Number(v.minimumMonths), 'month'))}.` : []}`],
      ['Unused work', c`Monthly Work that is not used or requested in a month ${x.f('unusedWork')}.`],
      ['Extra work', c`Work beyond the Monthly Work needs a written request and a fee agreed before work starts. Creator may refuse extra work.`],
      ['Revisions and response times', c`The fee includes ${x.f('revisionRounds')} ${x.unit('revisionRounds', 'round')} of revisions per item. Creator will reply to requests within ${x.f('replyDays')} business ${x.unit('replyDays', 'day')}. Client will give feedback within ${x.f('feedbackDays')} business ${x.unit('feedbackDays', 'day')}.`],
      ['Ownership and use', c`Creator owns the work until each monthly invoice is paid. After payment, Creator gives Client ${x.licence} to use that month's work for ${x.f('purposes')}, ${x.territory}, for ${x.f('term')}. Copyright stays with Creator.`],
      ['Ending the agreement', c`Either party may end this agreement by giving ${x.f('noticeDays')} ${x.unit('noticeDays', 'day')} written notice. Client will pay for work delivered up to the end date. If Client ends the agreement during a minimum term, the remaining months of the minimum term are due.`],
      ['Pause', c`Either party may request a pause of up to ${x.f('pauseDays')} ${x.unit('pauseDays', 'day')}. It needs the other party's agreement in writing.`],
      ['Portfolio', c`Creator may show the work in Creator's portfolio unless Client ticks: [ ] Client does not allow portfolio use.`],
      ...sharedClauses(x),
    ],
  },
];

export const TEMPLATE_KEYS = [OWN_PDF, ...TEMPLATES.map((t) => t.key)] as [string, ...string[]];
export const listTemplates = () => TEMPLATES.map(({ key, title, summary, fields }) => ({ key, title, summary, fields }));
const byKey = (key: string) => TEMPLATES.find((t) => t.key === key);
export const hasPortfolioClause = (key: string) => byKey(key)?.portfolio ?? false;

// ----- values -----

const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
/** Zero makes sense for these. An empty optional number already means "none". */
const MAY_BE_ZERO = new Set(['revisionRounds', 'cancelHours', 'noticeDays', 'pauseDays']);

function isGood(f: TField, v: unknown): v is string | number {
  if (f.type === 'money') return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= f.max;
  if (f.type === 'number') {
    if (typeof v !== 'number' || v > f.max) return false;
    if (f.decimals) return v > 0 && Number(v.toFixed(2)) === v;
    return Number.isInteger(v) && v >= (MAY_BE_ZERO.has(f.key) ? 0 : 1);
  }
  if (typeof v !== 'string' || v.length > f.max) return false;
  if (f.type === 'choice') return !!f.options?.some((o) => o.value === v);
  return f.type !== 'date' || isDay(v);
}

/** Keeps the known fields only. Empty values are left out; a wrong type or size is named in `bad`. */
export function readFields(key: string, raw: Record<string, unknown>): { values: TFieldValues; bad: string[] } {
  const values: TFieldValues = {};
  const bad: string[] = [];
  for (const f of byKey(key)?.fields ?? []) {
    const given = raw[f.key];
    const v = typeof given === 'string' ? cleanText(given, f.type === 'long') : given;
    if (v === undefined || v === null || v === '') continue;
    if (isGood(f, v)) values[f.key] = v;
    else bad.push(f.label);
  }
  return { values, bad };
}

export const missingFields = (key: string, values: TFieldValues): string[] =>
  (byKey(key)?.fields ?? [])
    .filter((f) => f.required && values[f.key] === undefined && !(f.key === 'balanceDate' && isFullDeposit(values)))
    .map((f) => f.label);

/** A draft may still miss its price; sending asks for it. */
export const depositTooHigh = (values: TFieldValues): boolean =>
  typeof values.depositCents === 'number' && typeof values.feeCents === 'number' && values.depositCents > values.feeCents;

// ----- the document -----

/** The full contract. `madeOn` is YYYY-MM-DD. Required fields without a value show as a blank line, so a draft can be read too. */
export function buildDocument(
  key: string, values: TFieldValues, p: TParties, number: string, madeOn: string,
): { document: TDocument; unsupported: string[] } | null {
  const t = byKey(key);
  if (!t) return null;
  const unsupported = new Set<string>();
  const clean = (text: string) => {
    const r = toPrintable(text);
    r.unsupported.forEach((ch) => unsupported.add(ch));
    return r.text;
  };
  const clauses = t.sections(fillers(t, values, p, madeOn), values).map(([heading, runs], i) =>
    ({ n: i + 1, heading, runs: runs.map((r) => ({ text: clean(r.text), fill: r.fill })) }));
  return { document: { number, title: t.title, notice: LEGAL_NOTE, clauses }, unsupported: [...unsupported] };
}

export const documentText = (d: TDocument): string => [
  d.title,
  `Created with Makora Studio. Document ${d.number}`,
  d.notice,
  ...d.clauses.map((x) => `${x.n}. ${x.heading}. ${x.runs.map((r) => r.text).join('')}`),
].join('\n\n');
