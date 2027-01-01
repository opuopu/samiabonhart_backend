import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from 'pdf-lib';

// Contract PDFs: our own text, the signature record page, and a check of uploaded PDFs.

const SIZE: [number, number] = [612, 792]; // US Letter
const MARGIN = 56;
const WIDTH = SIZE[0] - 2 * MARGIN;
const MAX_PAGES = 100;

// The built-in PDF fonts hold these characters only (Windows-1252).
const EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
const REPLACE: Record<string, string> = {
  '\t': '  ', '\r': '', '\u00a0': ' ', '\u202f': ' ', '\u2009': ' ', '\u00ad': '', '\u200b': '', '\u200c': '', '\u200d': '', '\ufeff': '', '\ufe0f': '',
  '\u2010': '-', '\u2011': '-', '\u2212': '-', '\u2192': '->', '\u2032': "'", '\u2033': '"',
  'Ł': 'L', 'ł': 'l', 'Đ': 'D', 'đ': 'd', 'Ħ': 'H', 'ħ': 'h', 'ı': 'i', 'ẞ': 'SS',
};
const printable = (c: string) => {
  const n = c.codePointAt(0) as number;
  return c === '\n' || (n >= 0x20 && n <= 0x7e) || (n > 0xa0 && n <= 0xff && n !== 0xad) || EXTRA.has(c);
};

/** Text with only characters our PDF can show. What has no close match is listed in `unsupported` and becomes "?". */
export function toPrintable(text: string): { text: string; unsupported: string[] } {
  const unsupported = new Set<string>();
  let out = '';
  for (const c of text.normalize('NFC').replace(/\r\n?/g, '\n')) {
    if (REPLACE[c] !== undefined) out += REPLACE[c];
    else if (printable(c)) out += c;
    else {
      const plain = [...c.normalize('NFKD').replace(/\p{M}/gu, '')];
      if (plain.length && plain.every(printable)) out += plain.join('');
      else {
        unsupported.add(c);
        out += '?';
      }
    }
  }
  return { text: out, unsupported: [...unsupported] };
}

function wrap(line: string, font: PDFFont, size: number): string[] {
  const fits = (s: string) => font.widthOfTextAtSize(s, size) <= WIDTH;
  const out: string[] = [];
  let current = '';
  for (let word of line.split(' ')) {
    const joined = current ? `${current} ${word}` : word;
    if (fits(joined)) {
      current = joined;
      continue;
    }
    if (current) out.push(current);
    while (!fits(word)) {
      let n = word.length - 1;
      while (n > 1 && !fits(word.slice(0, n))) n--;
      out.push(word.slice(0, n));
      word = word.slice(n);
    }
    current = word;
  }
  out.push(current);
  return out;
}

async function writer(doc: PDFDocument) {
  const normal = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page: PDFPage;
  let y = 0;
  const newPage = () => {
    page = doc.addPage(SIZE);
    y = SIZE[1] - MARGIN;
  };
  newPage();
  const write = (text: string, opts: { bold?: boolean; size?: number } = {}) => {
    const size = opts.size ?? 11;
    const font = opts.bold ? bold : normal;
    for (const raw of toPrintable(text).text.split('\n')) {
      for (const line of wrap(raw, font, size)) {
        if (y - size < MARGIN) newPage();
        y -= size * 1.45;
        if (line) page.drawText(line, { x: MARGIN, y, size, font, color: rgb(0.1, 0.1, 0.1) });
      }
    }
  };
  return { write };
}

const save = async (doc: PDFDocument) => Buffer.from(await doc.save({ updateFieldAppearances: false }));

async function textDoc(title: string, body: string): Promise<PDFDocument> {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  const { write } = await writer(doc);
  body.split('\n').forEach((line, i) => write(line, i === 0 ? { bold: true, size: 16 } : { bold: /^\d+\. /.test(line) }));
  return doc;
}

export const textPdf = async (title: string, body: string) => save(await textDoc(title, body));

export type TPdfProblem = 'ENCRYPTED' | 'BROKEN' | 'TOO_MANY_PAGES';

/** null = we can open it and add a page to it. Never throws. */
export async function pdfProblem(bytes: Uint8Array): Promise<TPdfProblem | null> {
  try {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    if (doc.isEncrypted) return 'ENCRYPTED';
    const pages = doc.getPageCount();
    if (pages > MAX_PAGES) return 'TOO_MANY_PAGES';
    if (pages < 1) return 'BROKEN';
    doc.getPages().forEach((p) => p.getSize());
    const { write } = await writer(doc);
    write('check');
    await PDFDocument.load(await save(doc));
    return null;
  } catch {
    return 'BROKEN';
  }
}

export type TSignRecord = {
  title: string; creatorName: string; clientName: string; signerName: string; signedAt: string; ip: string; device: string;
  consent: string; sha256: string; events: { what: string; at: string }[];
};

/** The contract with the record page at the end. The exact record, in any alphabet, is attached as a small file. */
export async function signedPdf(source: { text: string } | { pdf: Uint8Array }, r: TSignRecord): Promise<Buffer> {
  const doc = 'pdf' in source ? await PDFDocument.load(source.pdf, { updateMetadata: false }) : await textDoc(r.title, source.text);
  const { write } = await writer(doc);
  write('Signature record', { bold: true, size: 16 });
  const row = (label: string, value: string) => {
    write('');
    write(label, { bold: true });
    write(value.replace(/\s+/g, ' '));
  };
  row('Contract', r.title);
  row('Sent by', r.creatorName);
  row('Client', r.clientName);
  row('Signed by', r.signerName);
  row('Signed at', r.signedAt);
  row('IP address', r.ip);
  row('Device', r.device);
  row('Agreed to', r.consent);
  row('Fingerprint of the signed contract (SHA-256)', r.sha256);
  write('');
  write('History', { bold: true });
  r.events.forEach((e) => write(`${e.at}  ${e.what}`));
  await doc.attach(Buffer.from(JSON.stringify(r, null, 2), 'utf8'), 'signature-record.json', {
    mimeType: 'application/json', description: 'Signature record', creationDate: new Date(r.signedAt), modificationDate: new Date(r.signedAt),
  });
  return save(doc);
}
