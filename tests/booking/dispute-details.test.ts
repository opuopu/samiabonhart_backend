import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deliveryUrl, inHours, makeDb, makeProvider, seed, table } from './fakes';

// What Makora sees of a report (reason, when, who, names in the timeline) and what both sides hear about a split.

const h = vi.hoisted(() => ({ db: null as any, runAi: vi.fn() }));
vi.mock('../../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../../src/lib/ai/ai.service', async (orig) => ({ ...(await orig<object>()), runAi: h.runAi }));

import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { notify } from '../../src/lib/notify';
import { AdminService } from '../../src/modules/Admin/admin.service';
import { AiToolsService } from '../../src/modules/AiTools/aiTools.service';
import { registerDisputeExecutor } from '../../src/modules/Booking/booking.dispute';
import { splitNotices } from '../../src/modules/Booking/booking.disputeInfo';
import * as S from '../../src/modules/Booking/booking.service';
import { setPaymentProvider } from '../../src/modules/Payment/payment.provider';

const CLIENT = 'client-1';
const CREATOR = 'creator-user-1';
const ADMIN = 'login-1';
const REASON = 'Half of the photos are blurred. Write me at jo@mail.test';

let provider: ReturnType<typeof makeProvider>;
const refunds = () => provider.calls.filter((c) => c.name === 'refund');
const row = (id: string) => h.db.booking.rows.find((b: any) => b.id === id);
const decided = (user: string) => vi.mocked(notify).mock.calls.filter((c) => c[0] === user && c[1] === 'payment.dispute_resolved').map((c) => c[3].body);

beforeEach(async () => {
  h.db = makeDb();
  h.db.adminUser = table('adminUser');
  provider = makeProvider();
  setPaymentProvider(provider);
  clearBusinessRuleCache();
  registerDisputeExecutor();
  vi.mocked(notify).mockClear();
  h.runAi.mockReset();
  await seed(h.db, { priceCents: 12000 });
  Object.assign(h.db.user.rows.find((u: any) => u.id === CLIENT), { displayName: 'Jo Reed', handle: 'jo' });
  Object.assign(h.db.user.rows.find((u: any) => u.id === CREATOR), { displayName: null, handle: 'lena' });
  await h.db.adminUser.create({ data: { id: ADMIN, email: 'sam@x.io', role: 'ADMIN' } });
  await h.db.user.create({ data: { id: 'staff-user', email: 'sam@x.io', displayName: 'Sam Ortiz', role: 'ADMIN' } });
});

async function delivered() {
  const { booking } = await S.requestBooking(CLIENT, { offerId: 'offer-1', startsAt: inHours(72).toISOString(), whereKind: 'CREATOR_SPOT', agree: true } as any);
  await S.confirmCardHold(`pi_${booking.id}`, 12000);
  await S.accept(CREATOR, booking.id);
  await S.checkIn(CREATOR, booking.id, row(booking.id).sessionCode);
  await S.deliver(CREATOR, booking.id, { files: [{ fileUrl: deliveryUrl() }] });
  return booking.id as string;
}
async function disputed() {
  const id = await delivered();
  await S.openDispute(CLIENT, id, REASON, { asClientId: CLIENT });
  return id;
}
const resolve = (id: string, r: any) => AdminService.resolveDispute(ADMIN, id, r);

/** The fake database has no relations: add the ones the admin queries include. */
function withRelations(id: string) {
  const of = (t: string) => h.db[t].rows.filter((r: any) => r.bookingId === id);
  const events = of('bookingEvent').map((e: any, i: number) => ({ ...e, at: new Date(2027, 0, 1, 10, i) }));
  vi.spyOn(h.db.booking, 'findUnique').mockResolvedValueOnce({
    ...row(id), events, messages: [], ledger: of('ledgerEntry'), reviews: [], reports: [], deliveries: [], platforms: [], vibes: [],
    offer: { mode: 'FORME' }, client: { displayName: 'Jo Reed', handle: 'jo' }, creator: { userId: CREATOR, displayName: 'Lena Park' },
  });
  return events;
}

describe('split', () => {
  it('tells each side their own amount, refunds once, and both see the part that went back', async () => {
    const id = await disputed();
    const two = await Promise.allSettled([resolve(id, { resolution: 'SPLIT', clientCents: 5000 }), resolve(id, { resolution: 'SPLIT', clientCents: 5000 })]);
    expect(two.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(refunds().map((c) => c.args.amountCents)).toEqual([5000]);
    expect(h.db.ledgerEntry.rows.find((e: any) => e.kind === 'TRANSFER')).toMatchObject({ amountCents: 6300 });

    expect(decided(CLIENT)).toEqual(['We refunded $50.00 of $120.00.']);
    expect(decided(CREATOR)).toEqual(['You get $63.00 after the fee.']);
    expect(await S.getBooking(CLIENT, id)).toMatchObject({ status: 'REFUNDED', partialRefundCents: 5000, noDeliveryRefund: null });
    expect(await S.getBooking(CREATOR, id)).toMatchObject({ status: 'REFUNDED', partialRefundCents: 5000 });
  });

  it('a full refund keeps its texts and is not a part', async () => {
    const id = await disputed();
    expect((await S.getBooking(CLIENT, id)).partialRefundCents).toBeNull();
    await resolve(id, { resolution: 'REFUND' });
    expect(refunds().map((c) => c.args.amountCents)).toEqual([12000]);
    expect(decided(CLIENT)).toEqual(['We refunded this booking.']);
    expect(decided(CREATOR)).toEqual(['This booking was refunded after a report.']);
    expect((await S.getBooking(CLIENT, id)).partialRefundCents).toBeNull();
    expect((await S.getBooking(CREATOR, id)).partialRefundCents).toBeNull();
  });

  it('a split of the whole price is a full refund; a split of nothing says so and refunds nothing', async () => {
    const all = await disputed();
    await resolve(all, { resolution: 'SPLIT', clientCents: 12000 });
    expect(decided(CLIENT)).toEqual(['We refunded this booking.']);
    vi.mocked(notify).mockClear();

    const none = await disputed();
    await resolve(none, { resolution: 'SPLIT', clientCents: 0 });
    expect(refunds()).toHaveLength(1);
    expect(decided(CLIENT)).toEqual(['We looked at your report. There is no refund for this booking.']);
    expect(decided(CREATOR)).toEqual(['You get $108.00 after the fee.']);
    expect((await S.getBooking(CLIENT, none)).partialRefundCents).toBe(0);
  });

  it('a referral discount is not counted as money of the client, and the creator hears nothing of it', () => {
    const s = { toCardCents: 5000, toCreditCents: 0, platformFeeCents: 700, toCreatorCents: 6300 };
    expect(splitNotices(s, 11000)).toEqual({ client: 'We refunded $50.00 of $110.00.', creator: 'You get $63.00 after the fee.' });
  });
});

describe('admin booking detail', () => {
  it('has the reason, when and by whom, and a name on each event', async () => {
    const id = await disputed();
    await resolve(id, { resolution: 'SPLIT', clientCents: 5000 });
    const events = withRelations(id);
    const d = await AdminService.bookingDetail(id);
    const opened = events.find((e: any) => e.to === 'DISPUTED');
    expect(d.dispute).toEqual({ reason: REASON, openedAt: opened.at, openedByName: 'Jo Reed' });
    const name = (to: string) => d.events.find((e: any) => e.to === to)?.actorName;
    expect(name('ACCEPTED')).toBe('lena');
    expect(name('DISPUTED')).toBe('Jo Reed');
    expect(name('REFUNDED')).toBe('Sam Ortiz');
    expect(d.partialRefundCents).toBe(5000);
  });

  it('has no dispute when nobody reported, and no name for what the system did', async () => {
    const id = await delivered();
    await h.db.bookingEvent.create({ data: { bookingId: id, from: 'DELIVERED', to: 'RELEASED', actorId: null } });
    withRelations(id);
    const d = await AdminService.bookingDetail(id);
    expect(d.dispute).toBeNull();
    expect(d.events.at(-1)).toMatchObject({ to: 'RELEASED', actorName: null });
  });
});

it('the AI summary gets the reason and the names, without private data, and is told not to guess a gender', async () => {
  const id = await disputed();
  withRelations(id);
  h.runAi.mockResolvedValue({ ok: true, text: '', json: { summary: 'Jo Reed reported blurred photos.', timeline: [] }, aiLogId: 'log-1' });
  await AiToolsService.disputeSummary(ADMIN, id);
  const { system, messages } = h.runAi.mock.calls[0][0];
  const facts = JSON.parse(messages[0].content);
  expect(facts.people).toEqual({ client: 'Jo Reed', creator: 'Lena Park' });
  expect(facts.report).toMatchObject({ by: 'client', reason: 'Half of the photos are blurred. Write me at [email]' });
  expect(system).toMatch(/never .*"he".*"she"/i);
});
