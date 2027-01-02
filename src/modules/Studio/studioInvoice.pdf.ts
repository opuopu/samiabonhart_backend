import { PDFDocument, PDFFont, rgb, StandardFonts } from 'pdf-lib';
import { toPrintable } from './studioContract.pdf';
import { allRefunded, usd } from './studioInvoice.money';

const SIZE: [number, number] = [612, 792]; // US Letter
const MARGIN = 50;
const RIGHT = SIZE[0] - MARGIN;
const GREY = rgb(0.4, 0.4, 0.4);

export type TInvoicePdf = {
  number: string | null;
  business: string;
  address: string | null;
  taxId: string | null;
  logo: Buffer | null;
  client: { name: string; company: string | null; email: string | null };
  sentAt: string | null;
  dueDate: string | null;
  lines: { description: string; qty: number; unitPriceCents: number }[];
  subtotalCents: number;
  discountCents: number;
  taxBp: number;
  taxCents: number;
  totalCents: number;
  depositCents: number;
  paidCents: number;
  balanceCents: number;
  refundedCents: number;
  notes: string;
  isVoid: boolean;
};

const show = (v: string) => toPrintable(v).text;
/** "2027-01-20" as "Jan 20, 2027". */
const day = (v: string) => new Date(`${v}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });
const same = (a: string | null, b: string | null) => a?.trim().toLowerCase() === b?.trim().toLowerCase();

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of show(text).split('\n')) {
    let line = '';
    for (let word of para.split(' ')) {
      if (font.widthOfTextAtSize(line ? `${line} ${word}` : word, size) <= width) {
        line = line ? `${line} ${word}` : word;
        continue;
      }
      if (line) out.push(line);
      // A word longer than the column is cut.
      while (font.widthOfTextAtSize(word, size) > width) {
        let n = word.length - 1;
        while (n > 1 && font.widthOfTextAtSize(word.slice(0, n), size) > width) n--;
        out.push(word.slice(0, n));
        word = word.slice(n);
      }
      line = word;
    }
    out.push(line);
  }
  return out;
}

async function embedLogo(doc: PDFDocument, bytes: Buffer) {
  try {
    return bytes[0] === 0x89 ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
  } catch {
    return null; // not a PNG or JPEG: the invoice goes out without it
  }
}

export async function invoicePdf(inv: TInvoicePdf): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const normal = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let page = doc.addPage(SIZE);
  let y = SIZE[1] - MARGIN;
  const need = (h: number) => {
    if (y - h >= MARGIN) return;
    page = doc.addPage(SIZE);
    y = SIZE[1] - MARGIN;
  };
  const left = (t: string, x: number, size = 10, font = normal, color = rgb(0, 0, 0)) => page.drawText(t, { x, y, size, font, color });
  const right = (t: string, x: number, size = 10, font = normal) => page.drawText(t, { x: x - font.widthOfTextAtSize(t, size), y, size, font });
  const rule = () => page.drawLine({ start: { x: MARGIN, y }, end: { x: RIGHT, y }, thickness: 0.5, color: rgb(0.8, 0.8, 0.8) });

  const logo = inv.logo ? await embedLogo(doc, inv.logo) : null;
  if (logo) {
    const box = logo.scaleToFit(120, 50);
    page.drawImage(logo, { x: RIGHT - box.width, y: SIZE[1] - MARGIN - box.height + 10, ...box });
  }
  y -= 12;
  left(inv.isVoid ? 'Invoice (cancelled)' : allRefunded(inv) ? 'Invoice (refunded)' : inv.number ? 'Invoice' : 'Invoice (draft)', MARGIN, 22, bold);
  y -= 20;
  if (inv.number) left(show(inv.number), MARGIN, 11, normal, GREY);
  y -= 36;

  const half = (RIGHT - MARGIN) / 2 - 10;
  const top = y;
  const party = (title: string, x: number, parts: (string | null)[]) => {
    y = top;
    left(title, x, 9, normal, GREY);
    parts.filter((p): p is string => !!p).forEach((p, i) => {
      for (const l of wrap(p, i ? normal : bold, 10, half)) {
        y -= 14;
        left(l, x, 10, i ? normal : bold);
      }
    });
    return y;
  };
  const a = party('From', MARGIN, [inv.business, inv.address, inv.taxId && `Tax ID: ${inv.taxId}`]);
  const b = party('To', MARGIN + half + 20, [inv.client.name, same(inv.client.company, inv.client.name) ? null : inv.client.company, inv.client.email]);
  y = Math.min(a, b) - 26;
  left([inv.sentAt && `Date: ${day(inv.sentAt)}`, inv.dueDate && `Due: ${day(inv.dueDate)}`].filter(Boolean).join('     '), MARGIN);
  y -= 26;

  const col = { qty: 390, price: 475, amount: RIGHT };
  left('Description', MARGIN, 9, normal, GREY);
  right('Qty', col.qty, 9);
  right('Price', col.price, 9);
  right('Amount', col.amount, 9);
  y -= 8;
  rule();
  for (const l of inv.lines) {
    const text = wrap(l.description, normal, 10, col.qty - MARGIN - 50);
    need(16);
    y -= 16;
    right(String(l.qty), col.qty);
    right(usd(l.unitPriceCents), col.price);
    right(usd(l.qty * l.unitPriceCents), col.amount);
    text.forEach((t, i) => {
      if (i) {
        need(13);
        y -= 13;
      }
      left(t, MARGIN);
    });
  }
  y -= 12;
  need(150);
  rule();
  const sum = (label: string, cents: number, font = normal) => {
    y -= 17;
    left(label, 360, 10, font);
    right(usd(cents), col.amount, 10, font);
  };
  sum('Subtotal', inv.subtotalCents);
  if (inv.discountCents) sum('Discount', -inv.discountCents);
  if (inv.taxCents) sum(`Tax (${inv.taxBp / 100}%)`, inv.taxCents);
  sum('Total', inv.totalCents, bold);
  if (inv.depositCents) sum('Deposit', inv.depositCents);
  if (inv.paidCents) sum('Paid', -inv.paidCents);
  if (inv.refundedCents) sum('Refunded', inv.refundedCents);
  if (!inv.isVoid) sum('Balance due', inv.balanceCents, bold);

  if (inv.notes) {
    y -= 20;
    for (const l of wrap(inv.notes, normal, 10, RIGHT - MARGIN)) {
      need(14);
      y -= 14;
      left(l, MARGIN);
    }
  }
  return Buffer.from(await doc.save());
}
