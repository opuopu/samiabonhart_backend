import { PDFDocument, PDFFont, PDFPage, rgb, setCharacterSpacing, StandardFonts } from 'pdf-lib';
import { toPrintable } from './studioContract.pdf';
import { CONSENT_TEXT, TDocument, TICK_BOX, TRun } from './studioContract.templates';

// The branded contract PDF, after the client's sample. Contracts sent before it keep the plain one in studioContract.pdf.ts.

const SIZE: [number, number] = [612, 792]; // US Letter
const LEFT = 71;
const RIGHT = 541;
const TOP = 718;
const BOTTOM = 64;
const FOOTER_Y = 28;
const CLAUSE_X = LEFT + 24;
const TEXT = { size: 10.5, line: 15.8 };
const SMALL = { size: 9, line: 13.2 };

const GREEN = rgb(0.14, 0.28, 0.23);
const INK = rgb(0.13, 0.19, 0.17);
const GREY = rgb(0.42, 0.46, 0.44);
const ORANGE = rgb(0.77, 0.37, 0.23);
const SAND = rgb(0.984, 0.969, 0.945);
const LINE = rgb(0.9, 0.86, 0.79);
const WHITE = rgb(1, 1, 1);

const FOOTER = 'Makora Studio · getmakora.app · A general form, not legal advice. Makora is not a party to this agreement.';
const FOOTER_OWN = 'Makora Studio · getmakora.app · Makora is not a party to this agreement.';

export type TSigned = { name: string; at: string; ip: string; device: string };
export type TSignatures = {
  number: string;
  /** Names as they were when the contract was sent. */
  creatorName: string;
  clientName: string;
  clientCompany: string | null;
  timeZone: string;
  consent: string;
  hash: string | null;
  /** null = not signed yet. */
  creator: TSigned | null;
  client: TSigned | null;
  /** null = this contract does not ask. */
  noPortfolio: boolean | null;
  events: { what: string; at: string }[];
};

type TFonts = { body: PDFFont; bold: PDFFont; serif: PDFFont; script: PDFFont };
/** The only place that picks fonts. The brand fonts can be embedded here later. */
async function loadFonts(doc: PDFDocument): Promise<TFonts> {
  const [body, bold, serif, script] = await Promise.all(
    [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.TimesRoman, StandardFonts.TimesRomanItalic].map((f) => doc.embedFont(f)),
  );
  return { body, bold, serif, script };
}

type TPiece = { text: string; font: PDFFont; underline?: boolean; box?: boolean };
type TLine = { piece: TPiece; x: number; width: number }[];

const show = (s: string) => toPrintable(s).text.replace(/\s+/g, ' ');

/** As drawn: pdf-lib measures with kerning but draws without it. */
const widthOf = (font: PDFFont, text: string, size: number) => [...text].reduce((n, ch) => n + font.widthOfTextAtSize(ch, size), 0);

/** Breaks styled text into lines. A word longer than the line is cut. */
function layout(pieces: TPiece[], size: number, width: number): TLine[] {
  const lines: TLine[] = [[]];
  let x = 0;
  const put = (piece: TPiece, w: number) => {
    const line = lines[lines.length - 1];
    const last = line[line.length - 1];
    if (last && last.piece.font === piece.font && !last.piece.underline === !piece.underline && !last.piece.box && !piece.box) {
      last.piece = { ...last.piece, text: last.piece.text + piece.text };
      last.width += w;
    } else line.push({ piece, x, width: w });
    x += w;
  };
  const wide = (p: TPiece) => (p.box ? size : widthOf(p.font, p.text, size));
  const newLine = () => {
    lines.push([]);
    x = 0;
  };
  // A word may have several styles, like an underlined value with a comma after it.
  let word: TPiece[] = [];
  let gap: TPiece | null = null;
  const flush = () => {
    if (!word.length) return;
    const w = word.reduce((n, p) => n + wide(p), 0);
    const gapWidth = gap && x > 0 ? wide(gap) : 0;
    if (x > 0 && x + gapWidth + w > width) newLine();
    else if (gap && gapWidth) put(gap, gapWidth);
    for (const p of word) {
      let rest = p;
      while (!rest.box && x + wide(rest) > width) {
        let n = rest.text.length;
        while (n > 0 && x + wide({ ...rest, text: rest.text.slice(0, n) }) > width) n--;
        if (n === 0 && x === 0) n = 1;
        if (n > 0) {
          const head = { ...rest, text: rest.text.slice(0, n) };
          put(head, wide(head));
        }
        rest = { ...rest, text: rest.text.slice(n) };
        if (!rest.text) break;
        newLine();
      }
      if (rest.box || rest.text) put(rest, wide(rest));
    }
    word = [];
    gap = null;
  };
  for (const p of pieces) {
    if (p.box) {
      word.push(p);
      continue;
    }
    p.text.split(/( )/).forEach((part) => {
      if (part === ' ') {
        flush();
        gap = { ...p, text: ' ' };
      } else if (part) word.push({ ...p, text: part });
    });
  }
  flush();
  return lines;
}

const roundedBox = (w: number, h: number, r: number) =>
  `M ${r} 0 H ${w - r} Q ${w} 0 ${w} ${r} V ${h - r} Q ${w} ${h} ${w - r} ${h} H ${r} Q 0 ${h} 0 ${h - r} V ${r} Q 0 0 ${r} 0 Z`;

class Sheet {
  page!: PDFPage;
  y = 0;
  readonly added: PDFPage[] = [];
  constructor(private readonly doc: PDFDocument, readonly fonts: TFonts) {
    this.newPage();
  }

  newPage() {
    this.page = this.doc.addPage(SIZE);
    this.added.push(this.page);
    this.y = TOP;
  }

  /** Starts a new page when this much does not fit. */
  need(height: number) {
    if (this.y - height < BOTTOM) this.newPage();
  }

  spaced(text: string, x: number, y: number, size: number, font: PDFFont, color: typeof INK, spacing: number) {
    this.page.pushOperators(setCharacterSpacing(spacing));
    this.page.drawText(text, { x, y, size, font, color });
    this.page.pushOperators(setCharacterSpacing(0));
  }

  line(line: TLine, x: number, y: number, size: number, color: typeof INK, ticked = false) {
    for (const { piece, x: dx, width } of line) {
      if (piece.box) this.tickBox(x + dx, y, size, ticked);
      else this.page.drawText(piece.text, { x: x + dx, y, size, font: piece.font, color });
      if (piece.underline) this.page.drawLine({ start: { x: x + dx, y: y - 2.2 }, end: { x: x + dx + width, y: y - 2.2 }, thickness: 0.9, color: GREEN });
    }
  }

  private tickBox(x: number, y: number, size: number, ticked: boolean) {
    const side = size * 0.78;
    this.page.drawRectangle({ x: x + 1, y: y - 0.5, width: side, height: side, borderColor: INK, borderWidth: 0.8 });
    if (!ticked) return;
    const stroke = { thickness: 1.2, color: GREEN };
    this.page.drawLine({ start: { x: x + 1 + side * 0.2, y: y - 0.5 + side * 0.5 }, end: { x: x + 1 + side * 0.42, y: y - 0.5 + side * 0.22 }, ...stroke });
    this.page.drawLine({ start: { x: x + 1 + side * 0.42, y: y - 0.5 + side * 0.22 }, end: { x: x + 1 + side * 0.82, y: y - 0.5 + side * 0.8 }, ...stroke });
  }

  /** A box around text. Stays on one page. */
  box(pieces: TPiece[], opts: { fill?: typeof INK; border: typeof INK; dashed?: boolean; color: typeof INK }) {
    const width = RIGHT - LEFT;
    const lines = layout(pieces, SMALL.size, width - 24);
    const height = lines.length * SMALL.line + 18;
    this.need(height);
    this.page.drawSvgPath(roundedBox(width, height, 8), {
      x: LEFT, y: this.y, color: opts.fill, borderColor: opts.border, borderWidth: 0.9, borderDashArray: opts.dashed ? [3, 2] : undefined,
    });
    lines.forEach((l, i) => this.line(l, LEFT + 12, this.y - 19 - i * SMALL.line, SMALL.size, opts.color));
    this.y -= height;
  }

  paragraph(pieces: TPiece[], opts: { size: number; line: number; color: typeof INK }) {
    for (const l of layout(pieces, opts.size, RIGHT - LEFT)) {
      this.need(opts.line);
      this.line(l, LEFT, this.y - opts.size, opts.size, opts.color);
      this.y -= opts.line;
    }
  }
}

function header(s: Sheet, title: string, under: string) {
  const { bold, serif, body } = s.fonts;
  s.page.drawSvgPath(roundedBox(25, 25, 6), { x: LEFT, y: s.y, color: GREEN });
  s.page.drawText('m', { x: LEFT + (25 - serif.widthOfTextAtSize('m', 20)) / 2, y: s.y - 17.5, size: 20, font: serif, color: WHITE });
  s.spaced('MAKORA', LEFT + 33, s.y - 16.5, 11.5, bold, GREEN, 2.9);
  const label = 'STUDIO · CONTRACT';
  const spacing = 1.5;
  s.spaced(label, RIGHT - widthOf(bold, label, 8) - spacing * (label.length - 1), s.y - 15, 8, bold, ORANGE, spacing);
  s.page.drawLine({ start: { x: LEFT, y: s.y - 35 }, end: { x: RIGHT, y: s.y - 35 }, thickness: 1.2, color: GREEN });
  s.y -= 52;
  s.paragraph([{ text: show(title), font: serif }], { size: 26, line: 31, color: INK });
  s.y -= 6;
  s.paragraph([{ text: show(under), font: body }], { size: 9.5, line: 14, color: GREY });
  s.y -= 10;
}

function heading(s: Sheet, text: string, after: number) {
  s.need(20 + after);
  s.page.drawText(text, { x: LEFT, y: s.y - 14, size: 15, font: s.fonts.serif, color: GREEN });
  s.y -= 14 + after;
}

function clauses(s: Sheet, d: TDocument, ticked: boolean) {
  const { body, bold } = s.fonts;
  const pieces = (r: TRun): TPiece[] => {
    if (r.fill) return [{ text: show(r.text), font: body, underline: true }];
    const [before, ...after] = r.text.split(TICK_BOX);
    return [{ text: before, font: body }, ...after.flatMap((t): TPiece[] => [{ text: '', font: body, box: true }, { text: t, font: body }])];
  };
  for (const clause of d.clauses) {
    const lines = layout([{ text: `${clause.heading}.`, font: bold }, { text: ' ', font: body }, ...clause.runs.flatMap(pieces)], TEXT.size, RIGHT - CLAUSE_X);
    const height = lines.length * TEXT.line;
    // A clause stays together, unless it is longer than half a page.
    s.need(height <= (TOP - BOTTOM) / 2 ? height : TEXT.line * 2);
    s.page.drawText(`${clause.n}.`, { x: LEFT, y: s.y - TEXT.size, size: TEXT.size, font: bold, color: GREEN });
    for (const l of lines) {
      s.need(TEXT.line);
      s.line(l, CLAUSE_X, s.y - TEXT.size, TEXT.size, INK, ticked);
      s.y -= TEXT.line;
    }
    s.y -= 6.5;
  }
}

const when = (iso: string, timeZone: string, join: string) => {
  const d = new Date(iso);
  const date = d.toLocaleDateString('en-US', { timeZone, year: 'numeric', month: 'short', day: 'numeric' });
  return `${date}${join}${d.toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })}`;
};

/** "mobile app", "mobile web" or "web". The full text is in the attached record. */
export function deviceName(agent: string): string {
  if (/okhttp|expo|cfnetwork|darwin|dalvik|makora/i.test(agent)) return 'mobile app';
  if (/mobi|android|iphone|ipad/i.test(agent)) return 'mobile web';
  return /mozilla/i.test(agent) ? 'web' : 'unknown device';
}

function signatures(s: Sheet, r: TSignatures, own: boolean) {
  const { body, bold, script } = s.fonts;
  const gap = 22;
  const width = (RIGHT - LEFT - gap) / 2;
  const inner = width - 26;
  const card = (label: string, signed: TSigned | null, name: string, role: string) => {
    const text = signed ? show(signed.name) : '';
    let size = 20;
    while (size > 11 && widthOf(script, text, size) > inner) size--;
    const under = signed ? [`${signed.name} · ${role}`, `Signed ${when(signed.at, r.timeZone, ' · ')}`] : [`Typed name (signature) · ${name}`, 'Date and time: added when signed'];
    return {
      label, size,
      name: layout([{ text, font: script }], size, inner),
      under: under.flatMap((t) => layout([{ text: show(t), font: body }], SMALL.size, inner)),
    };
  };
  const cards = [
    card('CREATOR', r.creator, r.creatorName, 'Creator'),
    card('CLIENT', r.client, r.clientName, r.clientCompany || 'Client'),
  ];
  const nameHeight = Math.max(...cards.map((x) => x.name.length * x.size * 1.2));
  const height = 24 + nameHeight + 8 + Math.max(...cards.map((x) => x.under.length)) * SMALL.line + 12;
  // Heading, cards and record belong together.
  s.need(height + 175);
  s.y -= 8;
  heading(s, 'Signatures', 12);
  cards.forEach((x, i) => {
    const left = LEFT + i * (width + gap);
    s.page.drawSvgPath(roundedBox(width, height, 10), { x: left, y: s.y, borderColor: LINE, borderWidth: 0.9 });
    s.spaced(x.label, left + 13, s.y - 19, 7.5, bold, GREY, 1.5);
    const rule = s.y - 24 - nameHeight - 4;
    x.name.forEach((l, n) => s.line(l, left + 13, rule + 6 + (x.name.length - 1 - n) * x.size * 1.2, x.size, INK));
    s.page.drawLine({ start: { x: left + 13, y: rule }, end: { x: left + 13 + inner, y: rule }, thickness: 1, color: INK });
    x.under.forEach((l, n) => s.line(l, left + 13, rule - 11.5 - n * SMALL.line, SMALL.size, GREY));
  });
  s.y -= height + 12;

  const consentLabel = r.client ? 'Both parties agreed to: ' : 'Shown to each signer before signing: ';
  if (own || !r.client) {
    s.paragraph([{ text: consentLabel, font: bold }, { text: show(r.consent || CONSENT_TEXT), font: body }], { ...SMALL, color: GREY });
    s.y -= 8;
  }
  const sideText = (label: string, x: TSigned) => `${label}: ${x.name}, ${when(x.at, r.timeZone, ' ')}, IP ${x.ip || 'unknown'}, ${deviceName(x.device)}.`;
  let record = " Each signer's typed name, date and time, IP address and device, and the consent to sign electronically. A signed copy is emailed to both parties.";
  if (r.creator && r.client) {
    const choice = r.noPortfolio === null ? '' : r.noPortfolio ? ' Client ticked: Client does not allow portfolio use.' : ' Client did not tick the portfolio box.';
    record = ` Signed electronically through Makora Studio. Document ${r.number}. ${sideText('Creator', r.creator)} ${sideText('Client', r.client)}`
      + `${choice} Both parties agreed to sign electronically. A copy is emailed to both. Fingerprint (SHA-256): ${r.hash}`;
  }
  s.box(
    [{ text: r.client ? 'Signing record.' : 'Signing record (added automatically after signing).', font: bold }, { text: show(record), font: body }],
    { border: GREEN, dashed: true, color: GREEN },
  );
}

function footers(doc: PDFDocument, s: Sheet, text: string) {
  const all = doc.getPages();
  const { body } = s.fonts;
  for (const page of s.added) {
    const n = `Page ${all.findIndex((p) => p.ref === page.ref) + 1} of ${all.length}`;
    page.drawText(text, { x: 65, y: FOOTER_Y, size: 7.5, font: body, color: INK });
    page.drawText(n, { x: 547 - widthOf(body, n, 7.5), y: FOOTER_Y, size: 7.5, font: body, color: INK });
  }
}

/** Exact names, in any alphabet, and devices. Only in the signed file. */
async function attachRecord(doc: PDFDocument, r: TSignatures) {
  if (!r.client) return;
  const at = new Date(r.client.at);
  await doc.attach(Buffer.from(JSON.stringify(r, null, 2), 'utf8'), 'signature-record.json', {
    mimeType: 'application/json', description: 'Signature record', creationDate: at, modificationDate: at,
  });
}

const save = async (doc: PDFDocument) => Buffer.from(await doc.save({ updateFieldAppearances: false }));

/** A contract made from a template: a draft, sent or signed. */
export async function contractPdf(d: TDocument, r: TSignatures): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(d.title);
  const s = new Sheet(doc, await loadFonts(doc));
  header(s, d.title, `Created with Makora Studio. Document ${d.number}`);
  s.box([{ text: show(d.notice), font: s.fonts.body }], { fill: SAND, border: LINE, color: INK });
  s.y -= 22;
  heading(s, 'Agreement', 14);
  clauses(s, d, r.noPortfolio === true);
  signatures(s, r, false);
  footers(doc, s, FOOTER);
  await attachRecord(doc, r);
  return save(doc);
}

/** The creator's own PDF as it is, with a signature page after it. */
export async function ownPdfSigned(pdf: Uint8Array, title: string, r: TSignatures): Promise<Buffer> {
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  const s = new Sheet(doc, await loadFonts(doc));
  header(s, 'Signature page', `For "${title}". Signed with Makora Studio. Document ${r.number}`);
  signatures(s, r, true);
  footers(doc, s, FOOTER_OWN);
  await attachRecord(doc, r);
  return save(doc);
}
