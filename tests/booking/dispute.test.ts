import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { AdminService, setDisputeExecutor } from '../../src/modules/Admin/admin.service';
import { registerDisputeExecutor } from '../../src/modules/Booking/booking.dispute';
import * as S from '../../src/modules/Booking/booking.service';
import { bookingBalance } from '../../src/modules/Payment/payment.ledger';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

let provider: ReturnType<typeof makeProvider>;
const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const ADMIN = 'admin-1';

const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const ledger = (id: string) => h.db.ledgerEntry.rows.filter((e: any) => e.bookingId === id);
const refunds = () => provider.calls.filter((c) => c.name === 'refund');

beforeEach(() => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  registerDisputeExecutor();
});

/** A delivered booking (6000c, fee 600c) that the client reported. */
async function disputed() {
  await seed(h.db);
  const { booking } = await S.requestBooking(CLIENT, {
    offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'MY_LOCATION', placeText: 'Cafe', agree: true,
  } as any);
  await S.confirmCardHold(`pi_${booking.id}`, 6000); // Stripe webhook: card hold confirmed
  await S.accept(CREATOR, booking.id);
  await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode);
  await S.deliver(CREATOR, booking.id, { files: [{ fileUrl: deliveryUrl() }] });
  // Read by Makora only, so quoting contact details is fine.
  await S.openDispute(CLIENT, booking.id, 'Not as agreed, and wrote: text me on 202-555-0143', { asClientId: CLIENT });
  return booking.id;
}

describe('admin dispute resolve', () => {
  it('REFUND: full card refund, nothing to the creator, audited', async () => {
    const id = await disputed();
    expect(await AdminService.resolveDispute(ADMIN, id, { resolution: 'REFUND' })).toEqual({ bookingId: id, resolution: 'REFUND' });
    expect(row(id).status).toBe('REFUNDED');
    expect(refunds()).toEqual([expect.objectContaining({ args: expect.objectContaining({ amountCents: 6000 }) })]);
    expect(ledger(id).some((e: any) => e.kind === 'TRANSFER')).toBe(false);
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
    expect(h.db.auditLog.rows).toEqual([expect.objectContaining({ adminId: ADMIN, action: 'DISPUTE_REFUND', target: `booking:${id}` })]);
  });

  it('RELEASE: creator is paid, no refund', async () => {
    const id = await disputed();
    await AdminService.resolveDispute(ADMIN, id, { resolution: 'RELEASE' });
    expect(row(id).status).toBe('RELEASED');
    expect(refunds()).toHaveLength(0);
    expect(ledger(id).find((e: any) => e.kind === 'TRANSFER')).toMatchObject({ amountCents: 5400 });
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
    expect(h.db.auditLog.rows[0].action).toBe('DISPUTE_RELEASE');
  });

  it('SPLIT: client gets clientCents back, creator the rest less the fee', async () => {
    const id = await disputed();
    await AdminService.resolveDispute(ADMIN, id, { resolution: 'SPLIT', clientCents: 2000 });
    expect(row(id).status).toBe('REFUNDED');
    expect(refunds()[0].args.amountCents).toBe(2000);
    expect(ledger(id).find((e: any) => e.kind === 'TRANSFER')).toMatchObject({ amountCents: 3600 });
    expect(bookingBalance(ledger(id)).balanced).toBe(true);
  });

  it('rejects a split above the price and a booking that is not disputed; no audit row', async () => {
    const id = await disputed();
    await expect(AdminService.resolveDispute(ADMIN, id, { resolution: 'SPLIT', clientCents: 6001 })).rejects.toMatchObject({ statusCode: 400 });
    await AdminService.resolveDispute(ADMIN, id, { resolution: 'RELEASE' });
    await expect(AdminService.resolveDispute(ADMIN, id, { resolution: 'REFUND' })).rejects.toMatchObject({ statusCode: 400 });
    expect(h.db.auditLog.rows).toHaveLength(1);
  });

  it('501 when no executor is registered', async () => {
    const id = await disputed();
    setDisputeExecutor(null);
    await expect(AdminService.resolveDispute(ADMIN, id, { resolution: 'REFUND' })).rejects.toMatchObject({ statusCode: 501 });
    expect(row(id).status).toBe('DISPUTED');
  });
});
