import { inflateSync } from 'zlib';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/prisma', () => ({ prisma: {} }));
const h = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: h.send };
  },
}));

import { reminderDue } from '../src/jobs/studioInvoiceJobs';
import { sendInvoiceMail } from '../src/modules/Studio/studioInvoice.email';
import { allRefunded, assertPayable, cardFee, depositOf, invoiceTotals, nextRefundLog, share } from '../src/modules/Studio/studioInvoice.money';
import { invoicePdf } from '../src/modules/Studio/studioInvoice.pdf';
import { balanceOf } from '../src/modules/Studio/studioInvoice.service';
import { csvCell, periodDays } from '../src/modules/Studio/studioEarnings.service';

const line = (qty: number, unitPriceCents: number) => ({ description: 'x', qty, unitPriceCents });

describe('Studio totals', () => {
  it('takes the discount off before tax and rounds half up', () => {
    expect(invoiceTotals([line(2, 10_000), line(1, 5_050)], 1_000, 825)).toEqual({ subtotalCents: 25_050, taxCents: 1_984, totalCents: 26_034 }); // 1984.125
    expect(invoiceTotals([line(1, 50)], 0, 100).taxCents).toBe(1); // 0.5 goes up
    expect(invoiceTotals([line(1, 49)], 0, 100).taxCents).toBe(0);
    expect(invoiceTotals([], 0, 825)).toEqual({ subtotalCents: 0, taxCents: 0, totalCents: 0 });
  });

  it('refuses a discount over the subtotal and totals Stripe cannot take', () => {
    expect(() => invoiceTotals([line(1, 100)], 101, 0)).toThrow(/discount/);
    expect(() => invoiceTotals([line(2, 99_999_999)], 0, 0)).toThrow(/too high/);
    expect(() => invoiceTotals([line(1, 99_999_999)], 0, 1)).toThrow(/too high/);
  });

  it('stays exact at the largest amount', () => {
    for (const [a, p, w] of [[99_999_999, 999_999, 1_000_000], [99_999_999, 29_000, 1_000_000], [12_345_679, 825, 10_000]] as const) {
      expect(share(a, p, w)).toBe(Number((BigInt(a) * BigInt(p) * BigInt(2) + BigInt(w)) / (BigInt(2) * BigInt(w))));
    }
  });

  it('deposit: percent or amount, always lower than the total', () => {
    expect(depositOf(9_999, { type: 'PERCENT', value: 50 })).toBe(5_000);
    expect(depositOf(9_999, { type: 'AMOUNT', value: 2_000 })).toBe(2_000);
    expect(depositOf(9_999, null)).toBe(0);
    expect(() => depositOf(9_999, { type: 'AMOUNT', value: 9_999 })).toThrow(/lower/);
    expect(() => depositOf(10, { type: 'PERCENT', value: 1 })).toThrow(/lower/);
    expect(() => assertPayable(49, 0)).toThrow();
    expect(() => assertPayable(1_000, 960)).toThrow();
    expect(() => assertPayable(1_000, 500)).not.toThrow();
  });

  it('card fee plus Makora fee, never the whole amount', () => {
    expect(cardFee(10_000, { cardRate: 0.029, cardFixedCents: 30, makoraRate: 0 })).toEqual({ feeCents: 320, netCents: 9_680 });
    expect(cardFee(10_000, { cardRate: 0.029, cardFixedCents: 30, makoraRate: 0.01 })).toEqual({ feeCents: 420, netCents: 9_580 });
    expect(cardFee(50, { cardRate: 1, cardFixedCents: 30, makoraRate: 0 })).toEqual({ feeCents: 49, netCents: 1 });
  });
});

describe('money that went back in full', () => {
  it('leaves no balance due; a part that went back changes nothing', () => {
    const i = { status: 'PARTIAL', totalCents: 10_000, paidCents: 4_000 };
    expect([0, 3_999, 4_000].map((refundedCents) => balanceOf({ ...i, refundedCents }))).toEqual([6_000, 6_000, 0]);
    expect(balanceOf({ ...i, status: 'SENT', paidCents: 0, refundedCents: 0 })).toBe(10_000);
    expect(allRefunded({ paidCents: 0, refundedCents: 0 })).toBe(false);
  });
});

describe('refund log', () => {
  it('keeps each refund apart, and takes back one that failed', () => {
    const at = (d: string) => new Date(`2027-01-0${d}T10:00:00Z`);
    const one = nextRefundLog([], 0, 5_000, at('1'));
    const two = nextRefundLog(one, 5_000, 6_000, at('2'));
    expect(two).toEqual([{ at: at('1').toISOString(), amountCents: 5_000 }, { at: at('2').toISOString(), amountCents: 1_000 }]);
    expect(nextRefundLog(two, 6_000, 4_500)).toEqual([{ at: at('1').toISOString(), amountCents: 4_500 }]);
    expect(nextRefundLog(two, 6_000, 0)).toEqual([]);
  });
});

describe('Studio reminders, periods and CSV', () => {
  const inv = { dueDate: '2027-03-10', sentDay: '2027-03-01', days: [-3, 0, 3, 7], sent: [] as string[] };

  it('picks the reminder of the day, catches up one day and leaves out old ones', () => {
    expect(reminderDue(inv, '2027-03-06')).toBeNull();
    expect(reminderDue(inv, '2027-03-07')).toBe(-3);
    expect(reminderDue(inv, '2027-03-08')).toBe(-3);
    expect(reminderDue(inv, '2027-03-09')).toBeNull();
    expect(reminderDue({ ...inv, sent: ['-3'] }, '2027-03-08')).toBeNull();
    expect(reminderDue({ ...inv, sentDay: '2027-03-07' }, '2027-03-07')).toBeNull();
    expect(reminderDue(inv, '2027-03-30')).toBeNull();
  });

  it('week, month and year limits', () => {
    expect(periodDays('week', '2027-01-03')).toEqual({ from: '2026-12-28', next: '2027-01-04' });
    expect(periodDays('month', '2026-12-15')).toEqual({ from: '2026-12-01', next: '2027-01-01' });
    expect(periodDays('month', '2027-02-15')).toEqual({ from: '2027-02-01', next: '2027-03-01' });
    expect(periodDays('year', '2027-02-15')).toEqual({ from: '2027-01-01', next: '2028-01-01' });
  });

  it('a name cannot run as a formula', () => {
    for (const v of ['=HYPERLINK("x")', '+1', '-1', '@SUM(A1)', '\t=1', ' =1', '＝1']) expect(csvCell(v).replace(/^"/, '').startsWith("'")).toBe(true);
    expect(csvCell('Ann, "Bee"')).toBe('"Ann, ""Bee"""');
    expect(csvCell('Ann')).toBe('Ann');
  });
});

describe('Studio invoice email and PDF', () => {
  it('sends as the business, replies to the creator and escapes names in the HTML', async () => {
    h.send.mockResolvedValue({ data: { id: '1' }, error: null });
    vi.stubEnv('RESEND_API_KEY', 're_x');
    vi.stubEnv('EMAIL_FROM', 'Makora <no-reply@example.test>');
    await sendInvoiceMail({
      kind: 'INVOICE', to: 'ann@example.test', replyTo: 'maker@example.test', business: 'Lens <b>"Co"\r\nBcc: x@y.z', clientName: '<script>Ann</script>', number: 'A-0001',
      dueCents: 10_000, depositCents: 2_500, dueDate: new Date('2027-03-10T00:00:00Z'), overdue: false, payUrl: 'https://site.test/pay/abc', pdf: Buffer.from('pdf'),
    });
    vi.unstubAllEnvs();
    const mail = h.send.mock.calls[0][0];
    expect(mail.from).toBe('"Lens b Co Bcc: x@y.z via Makora" <no-reply@example.test>');
    expect(mail).toMatchObject({ to: 'ann@example.test', replyTo: 'maker@example.test', attachments: [{ filename: 'Invoice-A-0001.pdf' }] });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('<b>');
    expect(mail.text).toContain('$100.00');
    expect(mail.text).toContain('March 10, 2027');
  });

  it('makes a PDF with many lines and characters the font does not have', async () => {
    const pdf = await invoicePdf({
      number: 'A-0001', business: 'Łódź স্টুডিও', address: '1 Main St\nDC', taxId: '12-3456789', logo: Buffer.from('not an image'), client: { name: 'Salon Verde', company: 'salon verde', email: null },
      sentAt: '2027-03-01', dueDate: '2027-03-10', lines: Array.from({ length: 100 }, () => ({ description: 'word '.repeat(50), qty: 2, unitPriceCents: 1_000 })),
      subtotalCents: 200_000, discountCents: 100, taxBp: 825, taxCents: 1, totalCents: 1, depositCents: 1, paidCents: 1, balanceCents: 1, refundedCents: 1, notes: 'n\n'.repeat(80), isVoid: false,
    });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    // Text sits in packed page streams, as hex.
    const pages = pdf.toString('latin1').split(/stream\r?\n/).flatMap((s) => {
      try {
        return [inflateSync(Buffer.from(s, 'latin1')).toString('latin1')];
      } catch {
        return [];
      }
    }).join('');
    const has = (t: string) => pages.includes(Buffer.from(t).toString('hex').toUpperCase());
    expect(has('Tax ID: 12-3456789')).toBe(true);
    expect([has('Balance due'), has('Still due')]).toEqual([true, false]);
    expect(has('Date: Mar 1, 2027     Due: Mar 10, 2027')).toBe(true);
    expect([has('Salon Verde'), has('salon verde')]).toEqual([true, false]);
    expect(has('Invoice (refunded)')).toBe(true); // 1 cent paid, 1 cent back
  });
});
