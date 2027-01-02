import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, seed, table } from './fakes';

// A Now request tells the creator the city and about how far, never the exact place. That opens with accepting.

const h = vi.hoisted(() => ({ db: null as any }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import * as S from '../../src/modules/Booking/booking.service';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const PLACE = '401 Biscayne Blvd, Apt 12';
let id: string;

beforeEach(async () => {
  h.db = makeDb();
  h.db.city = table('city');
  setPaymentProvider(makeProvider());
  clearBusinessRuleCache();
  await seed(h.db);
  await h.db.city.create({ data: { name: 'Miami', label: null, lat: 25.76, lng: -80.19, signupOpen: true, signupRadiusMi: 50 } });
  const user = (uid: string) => h.db.user.rows.find((u: any) => u.id === uid);
  Object.assign(user(CLIENT), { lat: 25.77, lng: -80.18, mapVisibility: 'EVERYONE', placeName: 'Biscayne Tower', homeCity: 'Chicago, IL' });
  Object.assign(user(CREATOR), { lat: 25.79, lng: -80.19, mapVisibility: 'EVERYONE' });
  Object.assign(h.db.creatorProfile.rows[0], { online: true, availableUntil: new Date(Date.now() + 3_600_000) });
  const res = await S.requestBooking(CLIENT, { offerId: 'offer-1', kind: 'NOW', whereKind: 'MY_LOCATION', placeText: PLACE, agree: true } as any);
  id = res.booking.id;
  await S.confirmCardHold(`pi_${id}`, res.cardCents);
});

describe('the place of a Now request', () => {
  it('before accepting: city and whole miles only, in the list and on the page', async () => {
    const views = [await S.getBooking(CREATOR, id), (await S.listBookings(CREATOR, 'creator')).data[0]] as any[];
    for (const v of views) {
      expect(v).toMatchObject({ kind: 'NOW', status: 'REQUESTED', areaName: 'Miami', distanceMi: 2, placeText: null, placeSet: true });
      expect(JSON.stringify(v)).not.toMatch(/Biscayne|Apt 12|Chicago|25\.7|80\.1|"lat"|"lng"/);
    }
  });

  it('after accepting: the exact place', async () => {
    await S.accept(CREATOR, id, new Date(), { arrivalMinutes: 15 });
    expect(await S.getBooking(CREATOR, id)).toMatchObject({ placeText: PLACE });
  });

  it('a client who hides their area: neither city nor miles', async () => {
    h.db.user.rows.find((u: any) => u.id === CLIENT).mapVisibility = 'BOOKED';
    expect(await S.getBooking(CREATOR, id)).toMatchObject({ areaName: null, distanceMi: null, placeText: null });
  });
});
