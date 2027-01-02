import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCompPlusReminders } from '../../src/jobs/compPlusJobs';
import { runStudioOverdue, runStudioReminders } from '../../src/jobs/studioInvoiceJobs';
import { runStudioEventReminders, runStudioPlanEnded } from '../../src/jobs/studioJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { createAccessToken } from '../../src/modules/Auth/auth.utils';
import { lockCreator } from '../../src/modules/Studio/studio.rules';
import { getMetrics } from '../../src/modules/Metrics/metrics.service';
import { api, bearer, fakeStripe, outbox, prisma, stripeWebhook, TUser, uniqueEmail, V1 } from './helpers';
import { revenueCat } from './plus';

// Studio and the plan around it: leaving Makora, links of suspended and deleted creators, tax id, reminders, numbers.

type TMaker = TUser & { creatorId: string; account: string; handle: string; clientId: string };
const DAY = 86_400_000;
const NY = 'America/New_York';
const studio = fakeStripe.studio;
const weekly = Object.fromEntries(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].map((d) => [d, [{ start: '09:00', end: '17:00' }]]));
const date = new Intl.DateTimeFormat('en-CA', { timeZone: NY }).format(new Date(Date.now() + 10 * DAY));

const call = (m: TUser, method: 'get' | 'post' | 'patch', path: string, body?: object) => {
  const r = api()[method](`${V1}/studio${path}`).set(bearer(m));
  return body ? r.send(body) : r;
};
let ip = 0;
const from = () => `10.4.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`;
const open = (path: string) => api().get(`${V1}/public/studio${path}`).set('X-Forwarded-For', from());
const act = (path: string, body: object) => api().post(`${V1}/public/studio${path}`).set('X-Forwarded-For', from()).send(body);
const rule = async (key: string, value: boolean) => {
  await prisma.businessRule.update({ where: { key }, data: { value } });
  clearBusinessRuleCache();
};

let n = 0;
async function person(tag: string, role: 'CREATOR' | 'CLIENT' = 'CREATOR') {
  const email = uniqueEmail(tag);
  const handle = `${tag}_${++n}`;
  const u = await prisma.user.create({ data: { email, role, handle, emailVerifiedAt: new Date() } });
  return { id: u.id, email, handle, token: createAccessToken({ id: u.id, email, role }), refreshToken: '' };
}
async function newMaker(tag: string): Promise<TMaker> {
  const u = await person(tag);
  const account = `acct_${u.handle}`;
  const c = await prisma.creatorProfile.create({
    data: { userId: u.id, displayName: `${tag} Lens`, status: 'APPROVED', payoutAccountRef: account, payoutReady: true, availability: { timezone: NY, weekly } },
  });
  await prisma.subscription.create({ data: { userId: u.id, tier: 'STUDIO', status: 'ACTIVE', product: 'makora_studio_monthly', period: 'MONTHLY', store: 'APPLE' } });
  const client = await prisma.studioClient.create({ data: { creatorId: c.id, name: 'Ann Moss', email: uniqueEmail('ann') } });
  return { ...u, creatorId: c.id, account, clientId: client.id };
}
async function sentInvoice(m: TMaker, extra: object = {}) {
  const c = await call(m, 'post', '/invoices', { clientId: m.clientId, lines: [{ description: 'Photo day', qty: 1, unitPriceCents: 40_000 }], ...extra });
  const s = await call(m, 'post', `/invoices/${c.body.data.id}/send`);
  expect(s.status, JSON.stringify(s.body)).toBe(200);
  return { id: s.body.data.id as string, token: s.body.data.payUrl.split('/').pop() as string };
}

beforeAll(() => rule('STUDIO_ENABLED', true));
beforeEach(() => {
  outbox.length = 0;
});

describe('leaving Makora', () => {
  it('closes the link, sends requests and deposits back, stops writing; sent invoices can still be paid', async () => {
    const m = await newMaker('mira');
    const invoice = await sentInvoice(m, { dueDate: new Date(Date.now()).toISOString().slice(0, 10) });
    const service = (await call(m, 'post', '/services', { name: 'Portrait', durationMin: 60, priceCents: 20_000, depositPct: 25 })).body.data.id;
    expect((await call(m, 'patch', '/booking-link', { on: true })).status).toBe(200);
    const slots: string[] = (await open(`/book/${m.handle}/slots?serviceId=${service}&date=${date}`)).body.data.slots;
    const ask = async (startsAt: string) => {
      const email = uniqueEmail('lena');
      const r = await act(`/book/${m.handle}`, { serviceId: service, name: 'Lena Ford', email, startsAt });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return { email, token: r.body.data.token as string, url: r.body.data.checkoutUrl as string };
    };
    const done = (sessionId: string) => stripeWebhook('checkout.session.completed', { id: sessionId, object: 'checkout.session' }, { account: m.account });
    const byToken = (publicToken: string) => prisma.studioBookingRequest.findUniqueOrThrow({ where: { publicToken } });
    const paid = await ask(slots[0]);
    await done(studio.pay(paid.url).sessionId);
    const unpaid = await ask(slots[3]);
    await prisma.studioEvent.create({
      data: { creatorId: m.creatorId, title: 'Call', startsAt: new Date(Date.now() + 10 * 60_000), endsAt: new Date(Date.now() + 40 * 60_000), reminderMin: 30 },
    });

    const check = await api().get(`${V1}/creator/me/leave-check`).set(bearer(m));
    expect(check.body.data).toMatchObject({ canLeave: true, studio: { active: true, openInvoices: 1 } });
    expect((await api().post(`${V1}/creator/me/leave`).set(bearer(m))).status).toBe(200);

    await vi.waitFor(async () => expect((await byToken(paid.token)).status).toBe('DECLINED'), 5_000);
    await vi.waitFor(() => expect(outbox.filter((x) => x.to === paid.email && /cannot take/.test(x.subject))).toHaveLength(1), 5_000);
    expect(studio.byUrl(paid.url).refundedCents).toBe(5_000);
    // Paid after the creator left: the money goes back and nobody waits for an answer.
    await done(studio.pay(unpaid.url).sessionId);
    expect((await byToken(unpaid.token)).status).toBe('EXPIRED');
    expect(studio.byUrl(unpaid.url).refundedCents).toBe(5_000);

    expect((await open(`/book/${m.handle}`)).status).toBe(404);
    expect((await call(m, 'get', '/access')).body.data).toMatchObject({ isStudio: false, readOnly: true });
    expect((await call(m, 'get', `/invoices/${invoice.id}`)).status).toBe(200);
    expect((await call(m, 'post', '/clients', { name: 'New' })).body.code).toBe('STUDIO_REQUIRED');
    expect((await call(m, 'patch', '/booking-link', { on: true })).status).toBe(403);

    // 20:00 in New York, so the hour of the day does not decide.
    const evening = new Date(`${new Date(Date.now() + DAY).toISOString().slice(0, 10)}T01:00:00Z`);
    await prisma.studioInvoice.update({ where: { id: invoice.id }, data: { sentAt: new Date(evening.getTime() - 3 * DAY) } });
    const as = (status: 'LEFT' | 'APPROVED') => prisma.creatorProfile.update({ where: { id: m.creatorId }, data: { status } });
    expect(await runStudioReminders(evening)).toBe(0);
    await as('APPROVED');
    expect(await runStudioReminders(evening)).toBe(1);
    await as('LEFT');
    expect(await runStudioEventReminders()).toBe(0);
    await prisma.subscription.updateMany({ where: { userId: m.id }, data: { status: 'EXPIRED', periodEnd: new Date(Date.now() - 5 * DAY) } });
    expect(await runStudioPlanEnded()).toBe(0);
    await as('APPROVED');
    expect(await runStudioPlanEnded()).toBe(1);
    await as('LEFT');

    const r = await act(`/invoice/${invoice.token}/pay`, { part: 'FULL' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await done(studio.pay(r.body.data.checkoutUrl).sessionId);
    expect((await open(`/invoice/${invoice.token}`)).body.data.status).toBe('PAID');
  });
});

describe('leaving while a chat offer is being accepted', () => {
  it('both take the locks in the same order, so neither is stopped', async () => {
    const m = await newMaker('tess');
    let leaving: Promise<{ status: number }> | undefined;
    // What accepting does: the creator's times, and a moment later the creator's row.
    await prisma.$transaction(async (tx) => {
      await lockCreator(tx, m.creatorId, 'times');
      leaving = Promise.resolve(api().post(`${V1}/creator/me/leave`).set(bearer(m)));
      await vi.waitFor(async () => {
        const [{ n: waiting }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" FROM pg_locks WHERE "locktype" = 'advisory' AND NOT "granted"`;
        expect(waiting).toBe(1);
      }, 5_000);
      await tx.$queryRaw`SELECT 1 AS "ok" FROM "creator_profiles" WHERE "id" = ${m.creatorId} FOR UPDATE`;
    }, { timeout: 15_000 });
    expect((await leaving)?.status).toBe(200);
    expect((await prisma.creatorProfile.findUniqueOrThrow({ where: { id: m.creatorId } })).status).toBe('LEFT');
  });
});

describe('Studio switched off', () => {
  it('event, overdue and plan-ended notices wait until it is on again', async () => {
    const m = await newMaker('vera');
    const i = await sentInvoice(m);
    // Sent in time, then the due date passes.
    await prisma.studioInvoice.update({ where: { id: i.id }, data: { dueDate: new Date('2026-01-05') } });
    await prisma.studioEvent.create({
      data: { creatorId: m.creatorId, title: 'Call', startsAt: new Date(Date.now() + 10 * 60_000), endsAt: new Date(Date.now() + 40 * 60_000), reminderMin: 30 },
    });
    const gone = await newMaker('wim');
    await prisma.subscription.updateMany({ where: { userId: gone.id }, data: { status: 'EXPIRED', periodEnd: new Date(Date.now() - 5 * DAY) } });
    const run = async () => [await runStudioEventReminders(), await runStudioOverdue(), await runStudioPlanEnded()];
    await rule('STUDIO_ENABLED', false);
    try {
      expect(await run()).toEqual([0, 0, 0]);
    } finally {
      await rule('STUDIO_ENABLED', true);
    }
    expect((await prisma.studioInvoice.findUniqueOrThrow({ where: { id: i.id } })).overdueToldAt).toBeNull();
    expect((await run()).every((x) => x >= 1)).toBe(true);
  });
});

describe('invoice links', () => {
  it('work while Studio is off; suspended: can be read but not paid; deleted: gone', async () => {
    const m = await newMaker('omar');
    const i = await sentInvoice(m);
    const see = () => open(`/invoice/${i.token}`);
    const pay = () => act(`/invoice/${i.token}/pay`, { part: 'FULL' });
    await rule('STUDIO_ENABLED', false);
    expect((await see()).body.data.cardPayments).toBe(true);
    const first = await pay();
    expect(first.status).toBe(200);
    await rule('STUDIO_ENABLED', true);

    for (const [on, off] of [[{ status: 'SUSPENDED' }, { status: 'APPROVED' }], [{ user: { update: { suspendedAt: new Date() } } }, { user: { update: { suspendedAt: null } } }]] as const) {
      await prisma.creatorProfile.update({ where: { id: m.creatorId }, data: on });
      const r = await see();
      expect([r.status, r.body.data.cardPayments]).toEqual([200, false]);
      expect((await pay()).body.code).toBe('STUDIO_CARDS_OFF');
      await prisma.creatorProfile.update({ where: { id: m.creatorId }, data: off });
    }
    // The page at Stripe that was open before was closed as well.
    expect(studio.byUrl(first.body.data.checkoutUrl).open).toBe(false);

    await prisma.user.update({ where: { id: m.id }, data: { deletedAt: new Date() } });
    expect((await see()).status).toBe(404);
    expect((await pay()).status).toBe(404);
  });

  it('show the tax id the invoice was sent with, and keep it encrypted', async () => {
    const m = await newMaker('nora');
    const without = await sentInvoice(m);
    await call(m, 'patch', '/settings', { taxId: '12-3456789' });
    const i = await sentInvoice(m);
    await call(m, 'patch', '/settings', { taxId: '98-7654321' });
    expect((await open(`/invoice/${i.token}`)).body.data.taxId).toBe('12-3456789');
    expect((await open(`/invoice/${without.token}`)).body.data.taxId).toBeNull();
    const row = await prisma.studioInvoice.findUniqueOrThrow({ where: { id: i.id } });
    expect(JSON.stringify(row)).not.toContain('3456789');
    expect(JSON.stringify((await call(m, 'get', `/invoices/${i.id}`)).body)).not.toMatch(/3456789|taxIdEnc/);
  });
});

describe('plans', () => {
  it('an upgrade whose events arrive together ends with Studio only', async () => {
    const u = await person('finn');
    const now = Date.now();
    const event = (type: string, product: string, bought: number, extra: object = {}) => revenueCat({
      type, app_user_id: u.id, product_id: product, period_type: 'NORMAL', store: 'PLAY_STORE', purchased_at_ms: bought, event_timestamp_ms: now, expiration_at_ms: bought + 30 * DAY, ...extra,
    });
    await event('INITIAL_PURCHASE', 'makora_plus_monthly', now - 5 * DAY);
    const res = await Promise.all([
      event('EXPIRATION', 'makora_plus_monthly', now - 5 * DAY, { expiration_at_ms: now }),
      event('INITIAL_PURCHASE', 'makora_studio_monthly', now - 1_000),
      event('INITIAL_PURCHASE', 'makora_studio_monthly', now - 1_000),
      event('RENEWAL', 'makora_plus_monthly', now - 5 * DAY),
    ]);
    expect(res.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const rows = await prisma.subscription.findMany({ where: { userId: u.id }, orderBy: { tier: 'asc' } });
    expect(rows.map((r) => [r.tier, r.status])).toEqual([['PLUS', 'EXPIRED'], ['STUDIO', 'ACTIVE']]);
    const status = await api().get(`${V1}/plus/status`).set(bearer(u));
    expect(status.body.data).toMatchObject({ isStudio: true, tier: 'STUDIO', store: 'GOOGLE', compUntil: null });
  });

  it('free Plus that ends soon: no reminder next to a plan from the store', async () => {
    const [alone, both] = [await person('kim', 'CLIENT'), await person('lou', 'CLIENT')];
    const ends = new Date(Date.now() + 5 * DAY);
    for (const u of [alone, both]) await prisma.subscription.create({ data: { userId: u.id, store: 'COMP', status: 'ACTIVE', product: 'comp', period: 'ANNUAL', periodEnd: ends } });
    const plan = await prisma.subscription.create({ data: { userId: both.id, store: 'APPLE', tier: 'STUDIO', status: 'ACTIVE', product: 'makora_studio_monthly', period: 'MONTHLY', periodEnd: ends } });
    expect(await runCompPlusReminders()).toBe(1);
    await prisma.subscription.update({ where: { id: plan.id }, data: { status: 'EXPIRED' } });
    expect(await runCompPlusReminders()).toBe(1);
  });

  it('metrics count Plus and Studio apart, and nobody twice', async () => {
    const range = { from: new Date(Date.now() - DAY), to: new Date(Date.now() + DAY) };
    const before = await getMetrics(range);
    const now = new Date();
    const add = (userId: string, tier: 'PLUS' | 'STUDIO', store: 'APPLE' | 'COMP', extra: object = {}) =>
      prisma.subscription.create({ data: { userId, tier, store, status: 'ACTIVE', product: tier, period: 'MONTHLY', ...extra } });
    const [a, b] = [await person('ava', 'CLIENT'), await person('ben')];
    await add(a.id, 'PLUS', 'APPLE', { trialStartedAt: now });
    await add(b.id, 'PLUS', 'COMP');
    await add(b.id, 'STUDIO', 'APPLE', { trialStartedAt: now, trialConvertedAt: now });
    const after = await getMetrics(range);
    const diff = (k: 'plusTrialStarts' | 'plusTrialConversions' | 'studioTrialStarts' | 'studioTrialConversions' | 'plusMembers' | 'studioMembers') => after[k] - before[k];
    expect([diff('plusTrialStarts'), diff('plusTrialConversions'), diff('studioTrialStarts'), diff('studioTrialConversions')]).toEqual([1, 0, 1, 1]);
    expect([diff('plusMembers'), diff('studioMembers')]).toEqual([1, 1]);
  });
});
