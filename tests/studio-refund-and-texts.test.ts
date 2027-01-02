import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  studioInvoice: { findMany: vi.fn(), count: vi.fn(), aggregate: vi.fn(), fields: { paidCents: 'PAID_COLUMN' } },
  studioBookingRequest: { findUnique: vi.fn() },
  creatorProfile: { findUnique: vi.fn() },
}));
const tell = vi.hoisted(() => vi.fn());
const violation = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/prisma', () => ({ prisma: db }));
vi.mock('../src/lib/tell', () => ({ tell }));
vi.mock('../src/lib/email', () => ({ sendEmail: vi.fn(async () => true) }));
vi.mock('../src/modules/Strike/violation.service', () => ({ recordViolation: violation }));
vi.mock('../src/modules/Studio/studio.rules', async (orig) => ({
  ...(await orig<object>()), studioSettings: vi.fn(async () => ({ timeZone: 'America/New_York' })), isMakoraClient: vi.fn(async () => false),
}));

import { CONTACT_BLOCKED_MESSAGE } from '../src/lib/contactBlocker';
import { CreatorProfileService } from '../src/modules/CreatorProfile/creatorProfile.service';
import { ProfileService } from '../src/modules/Profile/profile.service';
import { announceRequest } from '../src/modules/Studio/studioBooking.notice';
import { listInvoices } from '../src/modules/Studio/studioInvoice.service';
import { InvoiceValidation } from '../src/modules/Studio/studioInvoice.validation';

const page = { page: 1, limit: 25, skip: 0 };
beforeEach(() => vi.clearAllMocks());

describe('invoice list', () => {
  const back = { status: { in: ['SENT', 'PARTIAL', 'PAID'] }, paidCents: { gt: 0 }, refundedCents: { gte: 'PAID_COLUMN' } };
  const whereOf = async (filter: string) => {
    await listInvoices('c1', InvoiceValidation.list.parse({ filter }), page);
    return db.studioInvoice.findMany.mock.lastCall?.[0].where;
  };
  beforeEach(() => {
    db.studioInvoice.findMany.mockResolvedValue([]);
    db.studioInvoice.count.mockResolvedValue(0);
    db.studioInvoice.aggregate.mockResolvedValue({ _sum: {} });
  });

  it('a fully refunded invoice is under Refunded, not under Paid or Sent', async () => {
    expect(await whereOf('refunded')).toMatchObject(back);
    expect(await whereOf('paid')).toMatchObject({ status: 'PAID', NOT: back });
    expect(await whereOf('sent')).toMatchObject({ status: { in: ['SENT', 'PARTIAL'] }, NOT: { refundedCents: { gte: 'PAID_COLUMN' } } });
  });

  it('rows carry what went back, and the paid total takes it off', async () => {
    db.studioInvoice.findMany.mockResolvedValue([{ id: 'i1', status: 'PAID', client: { name: 'Ana' }, totalCents: 18_000, paidCents: 18_000, refundedCents: 5_000, dueDate: null }]);
    db.studioInvoice.aggregate.mockResolvedValue({ _sum: { paidCents: 18_000, refundedCents: 5_000, totalCents: 0 } });
    const r = await listInvoices('c1', InvoiceValidation.list.parse({}), page);
    expect(r.rows[0]).toMatchObject({ status: 'PAID', refundedCents: 5_000 });
    expect(r.totals.paidCents).toBe(13_000);
  });
});

it('a booking request notification carries its time, and the text holds exactly that part', async () => {
  db.studioBookingRequest.findUnique.mockResolvedValue({
    id: 'r1', creatorId: 'c1', name: 'Ana', email: '', serviceName: 'Portrait', startsAt: new Date('2027-01-07T10:00:00Z'), publicToken: 't',
    creator: { userId: 'u1', displayName: 'Maya', user: { email: 'm@x.io', deletedAt: null }, studio: { businessName: null, timeZone: 'America/New_York' } },
  });
  await announceRequest('r1', 0);
  const [, type, payload, , body] = tell.mock.calls[0];
  expect(type).toBe('studio.booking_request');
  expect(payload).toMatchObject({ requestId: 'r1', when: { at: '2027-01-07T10:00:00.000Z', timeZone: 'America/New_York' } });
  expect(body).toContain(payload.when.text);
});

it('a bio is refused with words about the profile, and still counts', async () => {
  const bio = 'Call +1 202 555 0143';
  db.creatorProfile.findUnique.mockResolvedValue({ id: 'c1', userId: 'u1' });
  for (const save of [() => ProfileService.updateMe('u1', { bio }), () => CreatorProfileService.update('u1', { bio })]) {
    const message = await save().then(() => 'saved', (e: Error) => e.message);
    expect(message).toMatch(/not allowed in your profile/);
    expect(message).not.toMatch(/message/);
  }
  expect(violation.mock.calls.map((c) => c[1])).toEqual(['BIO', 'BIO']);
  expect(CONTACT_BLOCKED_MESSAGE).toMatch(/in messages/);
});
