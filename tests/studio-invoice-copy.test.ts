import { beforeEach, describe, expect, it, vi } from 'vitest';
import { table } from './booking/fakes';

const h = vi.hoisted(() => ({ db: null as any, mail: vi.fn() }));
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/email', () => ({ sendEmail: h.mail }));
vi.mock('../src/modules/Studio/studioInvoice.pdf', () => ({ invoicePdf: async () => Buffer.from('%PDF') }));

import { mailInvoice } from '../src/modules/Studio/studioInvoice.service';

const inv = {
  id: 'i1', number: 'INV-0001', status: 'SENT', currency: 'usd', totalCents: 20_000, subtotalCents: 20_000, discountCents: 0, taxBp: 0, taxCents: 0, depositCents: 0,
  paidCents: 0, refundedCents: 0, dueDate: null, notes: '', publicToken: 'SECRET', sentAt: new Date(), lines: [], payments: [], fromSnapshot: null, toSnapshot: null, creatorId: 'c1',
  client: { name: 'Ann Moss', company: null, email: 'ann@x.io', source: 'MAKORA' },
  creator: { displayName: 'Mira', studio: null, user: { email: 'mira@x.io' } },
} as any;
const copies = () => h.mail.mock.calls.map(([m]) => m).filter((m) => m.to === 'mira@x.io');

beforeEach(async () => {
  vi.resetAllMocks();
  h.mail.mockResolvedValue(true);
  h.db = { studioInvoice: table('studioInvoice') };
  await h.db.studioInvoice.create({ data: { id: 'i1', creatorCopyAt: null } });
});

describe('the creator gets a copy of a sent invoice', () => {
  it('once, without the pay link and without the email of the client', async () => {
    await mailInvoice(inv, 'INVOICE');
    await mailInvoice(inv, 'INVOICE'); // resend
    await mailInvoice(inv, 'REMINDER');
    expect(copies()).toHaveLength(1);
    expect(copies()[0]).toMatchObject({ subject: 'Copy of invoice INV-0001 to Ann Moss', attachments: [{ filename: 'Invoice-INV-0001.pdf' }] });
    expect(JSON.stringify(copies()[0])).not.toMatch(/SECRET|\/pay\/|ann@x\.io/);
  });

  it('not when the client got nothing; then with the resend', async () => {
    h.mail.mockRejectedValueOnce(new Error('bounced'));
    await expect(mailInvoice(inv, 'INVOICE')).rejects.toMatchObject({ code: 'STUDIO_EMAIL_FAILED' });
    expect(copies()).toHaveLength(0);
    await mailInvoice(inv, 'INVOICE');
    expect(copies()).toHaveLength(1);
  });

  it('a copy that fails does not fail the send, and the resend tries again', async () => {
    h.mail.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('down'));
    await expect(mailInvoice(inv, 'INVOICE')).resolves.toBeUndefined();
    await mailInvoice(inv, 'INVOICE');
    expect(copies()).toHaveLength(2);
    expect(h.db.studioInvoice.rows[0].creatorCopyAt).toBeInstanceOf(Date);
  });
});
