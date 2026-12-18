import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { notify } from '../../src/lib/notify';
import * as S from '../../src/modules/Booking/booking.service';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

let provider: ReturnType<typeof makeProvider>;
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const calls = (user: string, type: string) => vi.mocked(notify).mock.calls.filter((c) => c[0] === user && c[1] === type);

beforeEach(async () => {
  h.db = makeDb();
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  vi.mocked(notify).mockClear();
  await seed(h.db);
});

describe('dispute receipt to the reporter', () => {
  it('client report: "We got it" to the client, creator told, payment stays frozen', async () => {
    const { booking } = await S.requestBooking('client-1', {
      offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true,
    } as any);
    await S.confirmCardHold(`pi_${booking.id}`, 6000);
    await S.accept('creator-user-1', booking.id);
    await S.checkIn('creator-user-1', booking.id, row(booking.id).sessionCode);
    await S.deliver('creator-user-1', booking.id, { files: [{ fileUrl: deliveryUrl() }] });
    const before = provider.calls.length;

    await S.openDispute('client-1', booking.id, 'Files missing', { asClientId: 'client-1' });

    const receipt = calls('client-1', 'payment.dispute_received');
    expect(receipt).toHaveLength(1);
    expect(receipt[0][3]).toEqual({ title: 'We got it', body: 'We got your report and will reply within 1 business day.' });
    expect(calls('creator-user-1', 'payment.dispute_opened')).toHaveLength(1);
    expect(calls('creator-user-1', 'payment.dispute_received')).toHaveLength(0);
    expect(row(booking.id).status).toBe('DISPUTED');
    // Frozen: no refund, transfer or other money call after the report.
    expect(provider.calls.slice(before)).toEqual([]);
    expect(h.db.ledgerEntry.rows.filter((e: any) => e.type === 'RELEASE' || e.type === 'PAYOUT')).toEqual([]);
  });

  it('a report with no reporter (system) sends no receipt', async () => {
    const { booking } = await S.requestBooking('client-1', {
      offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true,
    } as any);
    await S.confirmCardHold(`pi_${booking.id}`, 6000);
    await S.accept('creator-user-1', booking.id);
    await S.checkIn('creator-user-1', booking.id, row(booking.id).sessionCode);
    await S.openDispute(null, booking.id, 'Flagged');
    expect(vi.mocked(notify).mock.calls.filter((c) => c[1] === 'payment.dispute_received')).toEqual([]);
  });
});
