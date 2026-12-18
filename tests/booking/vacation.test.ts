import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inHours, makeDb, makeProvider, seed } from './fakes';

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import * as S from '../../src/modules/Booking/booking.service';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

beforeEach(async () => {
  h.db = makeDb();
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
  await seed(h.db);
});

const request = () => S.requestBooking('client-1', { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true } as any);
const setVacation = (d: Date | null) => h.db.creatorProfile.update({ where: { id: 'creator-1' }, data: { vacationUntil: d } });

describe('vacation mode (CRTR-09)', () => {
  it('rejects a request while the creator is on vacation, and writes nothing', async () => {
    await setVacation(inHours(24 * 5));
    await expect(request()).rejects.toMatchObject({ statusCode: 400, message: 'This creator is on vacation' });
    expect(h.db.booking.rows).toHaveLength(0);
  });

  it('accepts requests again once the end date has passed or vacation is cleared', async () => {
    await setVacation(inHours(-1));
    expect((await request()).booking.status).toBe('REQUESTED');
    await h.db.booking.deleteMany({ where: {} });
    await setVacation(null);
    expect((await request()).booking.status).toBe('REQUESTED');
  });
});
