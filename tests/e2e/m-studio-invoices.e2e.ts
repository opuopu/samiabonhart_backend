import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runStudioOverdue, runStudioPaymentCheck, runStudioReminders } from '../../src/jobs/studioInvoiceJobs';
import { clearBusinessRuleCache } from '../../src/lib/businessRules';
import { createAccessToken } from '../../src/modules/Auth/auth.utils';
import { earningsCsv, studioEarnings } from '../../src/modules/Studio/studioEarnings.service';
import { startStudioCheckout } from '../../src/modules/Studio/studioPayment.service';
import { admin, api, bearer, fakeStripe, outbox, prisma, stripeWebhook, TUser, uniqueEmail, V1 } from './helpers';

type TMaker = TUser & { creatorId: string; account: string; clientId: string; clientEmail: string };
const DAY = 86_400_000;
const studio = fakeStripe.studio;
let maker: TMaker;
let other: TMaker;

async function user(tag: string, role: 'CREATOR' | 'CLIENT'): Promise<TUser> {
  const email = uniqueEmail(tag);
  const u = await prisma.user.create({ data: { email, role, handle: email.split('@')[0], emailVerifiedAt: new Date() } });
  return { id: u.id, email, token: createAccessToken({ id: u.id, email, role }), refreshToken: '' };
}

async function newMaker(tag: string): Promise<TMaker> {
  const u = await user(tag, 'CREATOR');
  const account = `acct_${tag}`;
  const c = await prisma.creatorProfile.create({ data: { userId: u.id, displayName: `${tag} Lens`, payoutAccountRef: account, payoutReady: true } });
  await prisma.subscription.create({ data: { userId: u.id, tier: 'STUDIO', status: 'ACTIVE', product: 'studio_monthly', period: 'MONTHLY', store: 'APPLE' } });
  const clientEmail = uniqueEmail(`${tag}-client`);
  const client = await prisma.studioClient.create({ data: { creatorId: c.id, name: 'Ann Moss', email: clientEmail } });
  return { ...u, creatorId: c.id, account, clientId: client.id, clientEmail };
}

const call = (m: TUser, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
  const r = api()[method](`${V1}/studio${path}`).set(bearer(m));
  return body ? r.send(body) : r;
};
const lines = (cents: number) => [{ description: 'Photo day', qty: 1, unitPriceCents: cents }];
type TSent = { id: string; number: string; token: string };
/** A due date is set after the send, so tests can use fixed and past days. */
async function sent(m: TMaker, cents = 100_000, { dueDate, ...extra }: { dueDate?: string; [k: string]: unknown } = {}): Promise<TSent> {
  const c = await call(m, 'post', '/invoices', { clientId: m.clientId, lines: lines(cents), ...extra });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  const s = await call(m, 'post', `/invoices/${c.body.data.id}/send`);
  expect(s.status, JSON.stringify(s.body)).toBe(200);
  if (dueDate) await prisma.studioInvoice.update({ where: { id: s.body.data.id }, data: { dueDate: new Date(dueDate) } });
  return { id: s.body.data.id, number: s.body.data.number, token: s.body.data.payUrl.split('/').pop() };
}
// Each request comes from another address, so the limits per address do not stop the tests.
let ip = 0;
const from = () => `10.1.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`;
const pay = (i: TSent, part = 'FULL', extra: object = {}) => api().post(`${V1}/public/studio/invoice/${i.token}/pay`).set('X-Forwarded-For', from()).send({ part, ...extra });
const view = (token: string) => api().get(`${V1}/public/studio/invoice/${token}`).set('X-Forwarded-For', from());
const row = (id: string) => prisma.studioInvoice.findUniqueOrThrow({ where: { id }, include: { payments: { orderBy: { createdAt: 'asc' } } } });
const done = (sessionId: string, account: string) => stripeWebhook('checkout.session.completed', { id: sessionId, object: 'checkout.session' }, { account });
const notices = (userId: string, type: string, invoiceId: string) =>
  prisma.notification.count({ where: { userId, type, payload: { path: ['invoiceId'], equals: invoiceId } } });
/** Notifications are written in the background. */
const settle = () => new Promise((r) => setTimeout(r, 200));

/** Checkout, pay on the Stripe page, webhook. */
async function payNow(m: TMaker, i: TSent, part = 'FULL') {
  const r = await pay(i, part);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const s = studio.pay(r.body.data.checkoutUrl);
  expect((await done(s.sessionId, m.account)).body.applied).toBe(true);
  return s;
}

beforeAll(async () => {
  await prisma.businessRule.update({ where: { key: 'STUDIO_ENABLED' }, data: { value: true } });
  clearBusinessRuleCache();
  maker = await newMaker('mira');
  other = await newMaker('omar');
});
beforeEach(() => {
  studio.refuseRefunds = false;
  outbox.length = 0;
});

describe('drafts, sending and access', () => {
  it('works out the totals itself and ignores amounts from the app', async () => {
    const r = await call(maker, 'post', '/invoices', {
      clientId: maker.clientId, lines: [{ description: 'Edit', qty: 3, unitPriceCents: 3_333 }], discountCents: 99, taxBp: 825, deposit: { type: 'PERCENT', value: 50 }, totalCents: 1, paidCents: 999,
    });
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ status: 'DRAFT', number: null, payUrl: null, subtotalCents: 9_999, taxCents: 817, totalCents: 10_717, depositCents: 5_359, paidCents: 0, balanceCents: 10_717 });
    const p = await call(maker, 'patch', `/invoices/${r.body.data.id}`, { lines: lines(20_000), taxBp: 0, discountCents: 0, deposit: null });
    expect(p.body.data).toMatchObject({ totalCents: 20_000, depositCents: 0 });
    expect((await call(maker, 'delete', `/invoices/${r.body.data.id}`)).status).toBe(200);
  });

  it('a sent invoice cannot be changed or deleted', async () => {
    const i = await sent(maker);
    expect((await call(maker, 'patch', `/invoices/${i.id}`, { lines: lines(1_000) })).body.code).toBe('STUDIO_INVOICE_SENT');
    expect((await call(maker, 'delete', `/invoices/${i.id}`)).status).toBe(409);
    expect((await call(maker, 'post', `/invoices/${i.id}/send`)).status).toBe(409);
    const mail = outbox.find((m) => m.to === maker.clientEmail);
    expect(mail).toMatchObject({ fromName: 'mira Lens via Makora', replyTo: maker.email });
    expect(mail?.attachments?.[0].content.subarray(0, 4).toString()).toBe('%PDF');
    const copy = outbox.filter((m) => m.to === maker.email && m.subject.startsWith('Copy of invoice'));
    expect(copy).toHaveLength(1);
    expect(copy[0].text).not.toContain('/pay/');
    expect(i.token.length).toBeGreaterThanOrEqual(32);
  });

  it('gives unique numbers without gaps when many are sent at once', async () => {
    const m = await newMaker('nora');
    await prisma.studioProfile.create({ data: { creatorId: m.creatorId, invoicePrefix: 'N-' } });
    const ids: string[] = [];
    for (let n = 0; n < 8; n++) ids.push((await call(m, 'post', '/invoices', { clientId: m.clientId, lines: lines(5_000) })).body.data.id);
    // One of them fails: it must not use up a number. One is pressed twice.
    await prisma.studioInvoice.update({ where: { id: ids[3] }, data: { depositCents: 4_990 } });
    const res = await Promise.all([...ids, ids[0]].map((id) => call(m, 'post', `/invoices/${id}/send`)));
    expect(res.filter((r) => r.status === 200)).toHaveLength(7);
    const numbers = (await prisma.studioInvoice.findMany({ where: { creatorId: m.creatorId, number: { not: null } } })).map((i) => i.number).sort();
    expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `N-000${n}`));
  });

  it('no invoice for Makora clients, and no sending without payouts', async () => {
    const mk = await prisma.studioClient.create({ data: { creatorId: maker.creatorId, name: 'From Makora', source: 'MAKORA', makoraUserId: other.id } });
    expect((await call(maker, 'post', '/invoices', { clientId: mk.id, lines: lines(1_000) })).body.code).toBe('STUDIO_MAKORA_CLIENT');
    const d = (await call(maker, 'post', '/invoices', { clientId: maker.clientId, lines: lines(1_000) })).body.data;
    // Became a Makora client after the draft was made.
    await prisma.studioClient.update({ where: { id: maker.clientId }, data: { source: 'MAKORA' } });
    expect((await call(maker, 'post', `/invoices/${d.id}/send`)).body.code).toBe('STUDIO_MAKORA_CLIENT');
    await prisma.studioClient.update({ where: { id: maker.clientId }, data: { source: 'OWN' } });
    await prisma.creatorProfile.update({ where: { id: maker.creatorId }, data: { payoutReady: false } });
    expect((await call(maker, 'post', `/invoices/${d.id}/send`)).body.code).toBe('STUDIO_PAYOUT_NOT_READY');
    await prisma.creatorProfile.update({ where: { id: maker.creatorId }, data: { payoutReady: true } });
    expect((await row(d.id)).status).toBe('DRAFT');
  });

  it('another creator gets 404 everywhere', async () => {
    const i = await sent(maker);
    const s = await payNow(maker, i);
    const p = (await row(i.id)).payments[0];
    expect((await call(other, 'get', `/invoices/${i.id}`)).status).toBe(404);
    expect((await call(other, 'patch', `/invoices/${i.id}`, { notes: 'x' })).status).toBe(404);
    expect((await call(other, 'delete', `/invoices/${i.id}`)).status).toBe(404);
    for (const a of ['send', 'resend', 'remind', 'void', 'duplicate']) expect((await call(other, 'post', `/invoices/${i.id}/${a}`)).status, a).toBe(404);
    expect((await call(other, 'get', `/invoices/${i.id}/pdf`)).status).toBe(404);
    expect((await call(other, 'post', `/invoices/${i.id}/mark-paid`, { amountCents: 1 })).status).toBe(404);
    expect((await call(other, 'post', `/invoices/${i.id}/refund`, { paymentId: p.id, amountCents: 100 })).status).toBe(404);
    const own = await sent(other);
    expect((await call(other, 'post', `/invoices/${own.id}/refund`, { paymentId: p.id, amountCents: 100 })).status).toBe(404);
    expect((await call(other, 'post', '/invoices', { clientId: maker.clientId, lines: lines(100) })).status).toBe(404);
    expect(s.refundedCents).toBe(0);
    const list = await call(other, 'get', '/invoices');
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual([own.id]);
  });
});

describe('the public link', () => {
  it('shows only what is on the invoice, is not stored or indexed, and counts the first open only', async () => {
    const i = await sent(maker, 10_000);
    const r = await view(i.token);
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.headers['x-robots-tag']).toContain('noindex');
    expect(r.body.data).toMatchObject({ number: i.number, status: 'SENT', clientName: 'Ann Moss', balanceCents: 10_000, cardPayments: true, payments: [] });
    const text = JSON.stringify(r.body);
    for (const secret of [i.id, maker.id, maker.creatorId, maker.clientId, maker.email, maker.clientEmail, maker.account]) expect(text).not.toContain(secret);
    const first = (await row(i.id)).viewedAt;
    await view(i.token);
    expect((await row(i.id)).viewedAt).toEqual(first);
    await settle();
    expect(await notices(maker.id, 'studio.invoice_viewed', i.id)).toBe(1);
    expect((await view('a'.repeat(43))).status).toBe(404);
    expect((await view(i.id)).status).toBe(404);
  });
});

describe('card payments', () => {
  it('deposit, then balance, on the creator account with the fee taken', async () => {
    const i = await sent(maker, 100_000, { deposit: { type: 'PERCENT', value: 30 } });
    const s = await payNow(maker, i, 'DEPOSIT');
    expect(s).toMatchObject({ accountId: maker.account, amountCents: 30_000, feeCents: 900 });
    let r = await row(i.id);
    expect(r).toMatchObject({ status: 'PARTIAL', paidCents: 30_000 });
    expect(r.payments[0]).toMatchObject({ kind: 'DEPOSIT', status: 'SUCCEEDED', feeCents: 900, netCents: 29_100 });
    expect((await pay(i, 'DEPOSIT')).body.code).toBe('STUDIO_DEPOSIT_PAID');
    expect((await payNow(maker, i, 'BALANCE')).amountCents).toBe(70_000);
    r = await row(i.id);
    expect(r).toMatchObject({ status: 'PAID', paidCents: 100_000 });
    expect(r.paidAt).not.toBeNull();
    expect((await pay(i)).body.code).toBe('STUDIO_ALREADY_PAID');
    // Studio money never touches the Makora ledger.
    expect(await prisma.ledgerEntry.count()).toBe(0);
  });

  it('a deposit counts what is already paid', async () => {
    const i = await sent(maker, 10_000, { deposit: { type: 'AMOUNT', value: 5_000 } });
    expect((await call(maker, 'post', `/invoices/${i.id}/mark-paid`, { amountCents: 2_000, note: 'Cash' })).body.data).toMatchObject({ status: 'PARTIAL', balanceCents: 8_000 });
    expect(studio.byUrl((await pay(i, 'DEPOSIT')).body.data.checkoutUrl).amountCents).toBe(3_000);
  });

  it('the amount cannot be sent by the browser', async () => {
    const i = await sent(maker, 10_000);
    const r = await pay(i, 'FULL', { amountCents: 100 });
    expect(studio.byUrl(r.body.data.checkoutUrl).amountCents).toBe(10_000);
  });

  it('the same choice in two tabs shares one page; another choice closes the older one', async () => {
    const i = await sent(maker, 10_000, { deposit: { type: 'AMOUNT', value: 4_000 } });
    const [a, b] = await Promise.all([pay(i), pay(i)]);
    expect(a.body.data.checkoutUrl).toBe(b.body.data.checkoutUrl);
    const d = await pay(i, 'DEPOSIT');
    expect(studio.byUrl(a.body.data.checkoutUrl).open).toBe(false);
    expect(studio.byUrl(d.body.data.checkoutUrl).open).toBe(true);
    expect((await row(i.id)).payments.filter((p) => p.status === 'PENDING')).toHaveLength(1);
  });

  it('paid at the last moment while another tab opens: counted once, nothing more to pay', async () => {
    const i = await sent(maker, 10_000, { deposit: { type: 'AMOUNT', value: 4_000 } });
    const full = (await pay(i)).body.data.checkoutUrl;
    studio.beforeExpire = () => void studio.pay(full);
    expect((await pay(i, 'DEPOSIT')).body.code).toBe('STUDIO_ALREADY_PAID');
    expect(await row(i.id)).toMatchObject({ status: 'PAID', paidCents: 10_000 });
    // The webhook of that payment comes later and changes nothing.
    expect((await done(studio.byUrl(full).sessionId, maker.account)).body.applied).toBe(false);
  });

  it('a second payment that still lands is sent back by itself and the creator is told', async () => {
    const i = await sent(maker, 10_000);
    const url = (await pay(i)).body.data.checkoutUrl;
    // Paid in cash meanwhile. Stripe closed the page, but the card payment was already on its way.
    expect((await call(maker, 'post', `/invoices/${i.id}/mark-paid`, { amountCents: 10_000 })).body.data.status).toBe('PAID');
    const s = studio.pay(url, true);
    await done(s.sessionId, maker.account);
    expect(studio.byUrl(url)).toMatchObject({ refundedCents: 10_000, feeReturned: true });
    const r = await row(i.id);
    expect(r).toMatchObject({ status: 'PAID', paidCents: 10_000, refundedCents: 0 });
    expect(r.payments.find((p) => p.method === 'CARD')).toMatchObject({ status: 'REFUNDED', refundedCents: 10_000 });
    await settle();
    expect(await notices(maker.id, 'studio.invoice_paid', i.id)).toBe(1);
    expect(studio.refunds.filter((x) => x.paymentIntentId === s.paymentIntentId)).toHaveLength(1);
  });

  it('the job finishes an automatic refund that failed', async () => {
    const i = await sent(maker, 10_000);
    const url = (await pay(i)).body.data.checkoutUrl;
    await call(maker, 'post', `/invoices/${i.id}/mark-paid`, { amountCents: 10_000 });
    const s = studio.pay(url, true);
    studio.refuseRefunds = true;
    await done(s.sessionId, maker.account);
    expect(studio.byUrl(url).refundedCents).toBe(0);
    studio.refuseRefunds = false;
    await runStudioPaymentCheck();
    expect(studio.byUrl(url).refundedCents).toBe(10_000);
  });

  it('without any fee there is no fee to give back', async () => {
    const keys = ['STUDIO_CARD_FEE_RATE', 'STUDIO_CARD_FEE_FIXED_CENTS'];
    const saved = await prisma.businessRule.findMany({ where: { key: { in: keys } } });
    await prisma.businessRule.updateMany({ where: { key: { in: keys } }, data: { value: 0 } });
    clearBusinessRuleCache();
    try {
      const i = await sent(maker, 10_000);
      const url = (await pay(i)).body.data.checkoutUrl;
      await call(maker, 'post', `/invoices/${i.id}/mark-paid`, { amountCents: 10_000 });
      await done(studio.pay(url, true).sessionId, maker.account);
      expect(studio.byUrl(url)).toMatchObject({ feeCents: 0, refundedCents: 10_000, feeReturned: false });
    } finally {
      for (const r of saved) await prisma.businessRule.update({ where: { key: r.key }, data: { value: r.value as never } });
      clearBusinessRuleCache();
    }
  });

  it('the admin total leaves out a payment that was sent back by itself', async () => {
    const boss = await admin();
    const total = async () => {
      const r = await api().get(`${V1}/admin/studio/overview`).set(bearer(boss));
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return [r.body.data.cardPaidCents, r.body.data.cardRefundedCents];
    };
    const [paid, refunded] = await total();
    const i = await sent(maker, 10_000);
    const url = (await pay(i)).body.data.checkoutUrl;
    await call(maker, 'post', `/invoices/${i.id}/mark-paid`, { amountCents: 10_000 });
    await done(studio.pay(url, true).sessionId, maker.account);
    expect(studio.byUrl(url).refundedCents).toBe(10_000);
    expect(await total()).toEqual([paid, refunded]);
    const j = await sent(maker, 7_000);
    await payNow(maker, j);
    await call(maker, 'post', `/invoices/${j.id}/refund`, { paymentId: (await row(j.id)).payments[0].id, amountCents: 2_000 });
    expect(await total()).toEqual([paid + 7_000, refunded + 2_000]);
  });

  it('a lost webhook is caught by the job and by the page', async () => {
    const a = await sent(maker, 10_000);
    studio.pay((await pay(a)).body.data.checkoutUrl);
    expect((await view(a.token)).body.data.status).toBe('PAID');
    const b = await sent(maker, 10_000);
    studio.pay((await pay(b)).body.data.checkoutUrl);
    await runStudioPaymentCheck(new Date(Date.now() + 11 * 60_000));
    expect((await row(b.id)).status).toBe('PAID');
  });

  it('expired and failed tries change nothing on the invoice', async () => {
    const i = await sent(maker, 10_000);
    const s = studio.byUrl((await pay(i)).body.data.checkoutUrl);
    await stripeWebhook('payment_intent.payment_failed', { id: 'pi_x', object: 'payment_intent' }, { account: maker.account });
    expect((await row(i.id)).payments[0].status).toBe('PENDING');
    s.open = false;
    await stripeWebhook('checkout.session.expired', { id: s.sessionId, object: 'checkout.session' }, { account: maker.account });
    const r = await row(i.id);
    expect(r).toMatchObject({ status: 'SENT', paidCents: 0 });
    expect(r.payments[0].status).toBe('FAILED');
    await payNow(maker, i);
    expect((await row(i.id)).status).toBe('PAID');
  });
});

describe('webhooks', () => {
  it('the same event twice, and several events at once, apply one time', async () => {
    const i = await sent(maker, 10_000);
    const s = studio.pay((await pay(i)).body.data.checkoutUrl);
    const body = { id: s.sessionId, object: 'checkout.session' };
    const same = { account: maker.account, id: 'evt_same_1' };
    const res = await Promise.all([stripeWebhook('checkout.session.completed', body, same), stripeWebhook('checkout.session.completed', body, same), done(s.sessionId, maker.account)]);
    expect(res.filter((r) => r.body.applied)).toHaveLength(1);
    expect(await row(i.id)).toMatchObject({ status: 'PAID', paidCents: 10_000 });
  });

  it('refund before completed, and completed after: same end', async () => {
    const i = await sent(maker, 10_000);
    const s = studio.pay((await pay(i)).body.data.checkoutUrl);
    s.refundedCents = 2_500;
    await stripeWebhook('charge.refunded', { id: 'ch_1', object: 'charge', payment_intent: s.paymentIntentId }, { account: maker.account });
    await done(s.sessionId, maker.account);
    const r = await row(i.id);
    expect(r).toMatchObject({ status: 'PAID', paidCents: 10_000, refundedCents: 2_500 });
    expect(r.payments[0]).toMatchObject({ status: 'PARTIALLY_REFUNDED', refundedCents: 2_500 });
  });

  it('an event of another account, or without one, is ignored', async () => {
    const i = await sent(maker, 10_000);
    const s = studio.pay((await pay(i)).body.data.checkoutUrl);
    expect((await done(s.sessionId, other.account)).body.applied).toBe(false);
    expect((await stripeWebhook('checkout.session.completed', { id: s.sessionId, object: 'checkout.session' })).body.applied).toBe(false);
    expect((await row(i.id)).status).toBe('SENT');
    expect((await done(s.sessionId, maker.account)).body.applied).toBe(true);
    s.dispute = 'OPEN';
    await stripeWebhook('charge.dispute.created', { id: 'dp_o', object: 'dispute', payment_intent: s.paymentIntentId }, { account: other.account });
    expect((await row(i.id)).payments[0].status).toBe('SUCCEEDED');
  });

  it('an amount that does not match our row is not taken as paid', async () => {
    const i = await sent(maker, 10_000);
    const s = studio.pay((await pay(i)).body.data.checkoutUrl);
    s.amountCents = 100;
    expect((await done(s.sessionId, maker.account)).body.applied).toBe(false);
    expect((await row(i.id)).status).toBe('SENT');
  });

  it('connected-account events never touch bookings, tips or seats', async () => {
    const c = await user('buyer', 'CLIENT');
    const offer = await prisma.offer.create({ data: { creatorId: maker.creatorId, title: 'Reel', mode: 'FORME', goals: ['REEL'], durationMin: 60, priceCents: 6_000 } as never });
    const b = await prisma.booking.create({
      data: { clientId: c.id, creatorId: maker.creatorId, offerId: offer.id, offerTitle: 'Reel', startsAt: new Date(Date.now() + DAY), durationMin: 60, priceCents: 6_000, status: 'DELIVERED', whereKind: 'MY_LOCATION', placeText: 'Union Station', platformFeeCents: 600, creatorCents: 5_400, sessionCode: '1234', expiresAt: new Date(Date.now() + DAY), paymentIntentId: 'pi_booking' } as never,
    });
    const dispute = { id: 'dp_b', object: 'dispute', amount: 6_000, currency: 'usd', payment_intent: 'pi_booking' };
    for (const [type, obj] of [
      ['charge.dispute.created', dispute],
      ['payment_intent.canceled', { id: 'pi_booking', object: 'payment_intent' }],
      ['payment_intent.amount_capturable_updated', { id: 'pi_booking', object: 'payment_intent', amount_capturable: 6_000 }],
      ['payment_intent.succeeded', { id: 'pi_tip', object: 'payment_intent', amount: 500, amount_received: 500, currency: 'usd', metadata: { kind: 'tip', bookingId: b.id } }],
    ] as const) expect((await stripeWebhook(type, obj, { account: maker.account })).body.applied, type).toBe(false);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('DELIVERED');
    expect(await prisma.ledgerEntry.count({ where: { bookingId: b.id } })).toBe(0);
    // The same dispute on Makora's own account still works as before.
    expect((await stripeWebhook('charge.dispute.created', dispute)).body.applied).toBe(true);
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).status).toBe('DISPUTED');
  });

  it('dispute opened, won and lost; an old "created" event cannot reopen it', async () => {
    const i = await sent(maker, 10_000);
    const live = await payNow(maker, i);
    const send = (type: string) => stripeWebhook(type, { id: 'dp_1', object: 'dispute', payment_intent: live.paymentIntentId }, { account: maker.account });
    const status = async () => (await row(i.id)).payments[0].status;
    live.dispute = 'OPEN';
    await send('charge.dispute.created');
    expect(await status()).toBe('DISPUTED');
    await settle();
    expect(await notices(maker.id, 'studio.payment_disputed', i.id)).toBe(1);
    const p = (await row(i.id)).payments[0];
    expect((await call(maker, 'post', `/invoices/${i.id}/refund`, { paymentId: p.id, amountCents: 100 })).body.code).toBe('STUDIO_PAYMENT_DISPUTED');
    live.dispute = 'NONE';
    await send('charge.dispute.closed');
    await send('charge.dispute.created');
    expect(await status()).toBe('SUCCEEDED');
    live.dispute = 'LOST';
    await send('charge.dispute.closed');
    expect(await status()).toBe('DISPUTED');
    expect((await row(i.id)).status).toBe('PAID'); // the client is not asked to pay again
  });
});

describe('refunds, void and the ended plan', () => {
  it('partial refunds up to what is left, also after the plan ended', async () => {
    const m = await newMaker('pia');
    const i = await sent(m, 10_000);
    const j = await sent(m, 5_000);
    const s = await payNow(m, i);
    const p = (await row(i.id)).payments[0];
    await prisma.subscription.updateMany({ where: { userId: m.id }, data: { status: 'EXPIRED', periodEnd: new Date(Date.now() - DAY) } });
    const refund = (amountCents: number) => call(m, 'post', `/invoices/${i.id}/refund`, { paymentId: p.id, amountCents });
    expect((await refund(4_000)).body.data.payments[0]).toMatchObject({ status: 'PARTIALLY_REFUNDED', refundedCents: 4_000, refundableCents: 6_000 });
    expect((await refund(6_001)).body.code).toBe('STUDIO_REFUND_TOO_HIGH');
    expect((await refund(0)).status).toBe(400);
    // Two at once: together more than what is left, so only one goes through.
    const both = await Promise.all([refund(4_000), refund(4_000)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(s.refundedCents).toBe(8_000);
    const last = (await refund(2_000)).body.data;
    expect(last.payments[0].status).toBe('REFUNDED');
    expect(last.trail.filter((t: { kind: string }) => t.kind === 'REFUND').map((t: { amountCents: number }) => t.amountCents)).toEqual([4_000, 4_000, 2_000]);
    // The client sees it too.
    expect((await view((await row(i.id)).publicToken as string)).body.data).toMatchObject({ status: 'PAID', refundedCents: 10_000 });
    expect((await refund(1)).status).toBe(409);
    // Plan ended: sending stops, the client can still pay.
    expect((await call(m, 'post', `/invoices/${j.id}/remind`)).status).toBe(403);
    expect((await call(m, 'post', '/invoices', { clientId: m.clientId, lines: lines(100) })).status).toBe(403);
    await payNow(m, j);
    expect((await row(j.id)).status).toBe('PAID');
  });

  it('a lost answer does not refund twice', async () => {
    const i = await sent(maker, 10_000);
    const s = await payNow(maker, i);
    const p = (await row(i.id)).payments[0];
    const refund = (amountCents: number) => call(maker, 'post', `/invoices/${i.id}/refund`, { paymentId: p.id, amountCents });
    studio.loseRefundAnswer = true;
    expect((await refund(3_000)).status).toBe(200);
    expect(s.refundedCents).toBe(3_000);
    // A refund made in Stripe that we did not hear about yet: look again before sending more money.
    s.refundedCents = 5_000;
    expect((await refund(2_000)).body.code).toBe('STUDIO_PAYMENT_CHANGED');
    expect((await row(i.id)).refundedCents).toBe(5_000);
    studio.refuseRefunds = true;
    expect((await refund(2_000)).body.code).toBe('STUDIO_REFUND_REFUSED');
  });

  it('void only when nothing was paid; an open checkout is closed first', async () => {
    const i = await sent(maker, 10_000);
    const url = (await pay(i)).body.data.checkoutUrl;
    expect((await call(maker, 'post', `/invoices/${i.id}/void`)).body.data).toMatchObject({ status: 'VOID', balanceCents: 0 });
    expect(studio.byUrl(url).open).toBe(false);
    expect((await pay(i)).body.code).toBe('STUDIO_INVOICE_CLOSED');
    expect((await call(maker, 'post', `/invoices/${i.id}/mark-paid`, { amountCents: 100 })).body.message).toContain('cancelled');
    const j = await sent(maker, 10_000);
    await call(maker, 'post', `/invoices/${j.id}/mark-paid`, { amountCents: 100 });
    expect((await call(maker, 'post', `/invoices/${j.id}/void`)).body.code).toBe('STUDIO_INVOICE_PAID');
    const manual = (await row(j.id)).payments[0];
    expect((await call(maker, 'post', `/invoices/${j.id}/refund`, { paymentId: manual.id, amountCents: 100 })).body.code).toBe('STUDIO_REFUND_CARD_ONLY');
    expect((await call(maker, 'post', `/invoices/${j.id}/mark-paid`, { amountCents: 9_901 })).body.code).toBe('STUDIO_AMOUNT_TOO_HIGH');
  });
});

describe('letters the PDF cannot show', () => {
  it('stop the sending with a clear message, and no number is used up', async () => {
    const m = await newMaker('rosa');
    const d = (await call(m, 'post', '/invoices', { clientId: m.clientId, lines: [{ description: 'Reel 🎥', qty: 1, unitPriceCents: 9_000 }] })).body.data;
    const r = await call(m, 'post', `/invoices/${d.id}/send`);
    expect([r.status, r.body.code]).toEqual([400, 'STUDIO_INVOICE_TEXT']);
    expect(r.body.message).toContain('🎥');
    await call(m, 'patch', `/invoices/${d.id}`, { lines: lines(9_000) });
    expect((await call(m, 'post', `/invoices/${d.id}/send`)).body.data.number).toMatch(/0*1$/);
  });
});

describe('the list filter', () => {
  it('void gives only the cancelled invoices of this creator, all still gives every one', async () => {
    const [m, other] = [await newMaker('nora'), await newMaker('elsa')];
    const [open, off, theirs] = [await sent(m, 10_000), await sent(m, 20_000), await sent(other, 30_000)];
    await call(m, 'post', `/invoices/${off.id}/void`);
    await call(other, 'post', `/invoices/${theirs.id}/void`);
    const ids = async (filter: string) => (await call(m, 'get', `/invoices?filter=${filter}`)).body.data.map((r: { id: string }) => r.id);
    const res = await call(m, 'get', '/invoices?filter=void');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ id: off.id, status: 'VOID' });
    expect(res.body.meta.total).toBe(1);
    expect((await ids('all')).sort()).toEqual([open.id, off.id].sort());
    expect(await ids('sent')).toEqual([open.id]);
    expect((await call(m, 'get', '/invoices?filter=cancelled')).status).toBe(400);
  });
});

describe('money that went back in full', () => {
  it('no longer counts as waiting, and the invoice can be voided', async () => {
    const m = await newMaker('ines');
    for (const part of ['DEPOSIT', 'FULL']) {
      const i = await sent(m, 10_000, { deposit: { type: 'AMOUNT', value: 4_000 }, dueDate: '2026-01-05' });
      await payNow(m, i, part);
      const p = (await row(i.id)).payments[0];
      await call(m, 'post', `/invoices/${i.id}/refund`, { paymentId: p.id, amountCents: 1_000 });
      expect((await call(m, 'post', `/invoices/${i.id}/void`)).body.code).toBe('STUDIO_INVOICE_PAID');
      if (part === 'DEPOSIT') expect((await studioEarnings(m.creatorId, { period: 'month' })).waitingCents).toBe(6_000);
      await call(m, 'post', `/invoices/${i.id}/refund`, { paymentId: p.id, amountCents: p.amountCents - 1_000 });
      expect(await studioEarnings(m.creatorId, { period: 'month' })).toMatchObject({ waitingCents: 0, waitingCount: 0 });
      expect((await call(m, 'get', '/invoices')).body.meta.totals.waitingCents).toBe(0);
      expect((await call(m, 'get', '/summary')).body.data).toMatchObject({ waitingCents: 0, overdue: [] });
      const v = await call(m, 'post', `/invoices/${i.id}/void`);
      expect(v.body.data, JSON.stringify(v.body)).toMatchObject({ status: 'VOID', balanceCents: 0, refundedCents: p.amountCents });
    }
  });
});

describe('a part paid invoice whose payments all went back', () => {
  it('asks nobody for money any more, and a late payment goes straight back', async () => {
    const m = await newMaker('lara');
    const i = await sent(m, 10_000, { deposit: { type: 'AMOUNT', value: 4_000 }, dueDate: '2026-01-05' });
    await payNow(m, i, 'DEPOSIT');
    const open = (await pay(i, 'BALANCE')).body.data.checkoutUrl;
    const p = (await row(i.id)).payments[0];
    const act = (name: string, body?: object) => call(m, 'post', `/invoices/${i.id}/${name}`, body);
    // A part went back: the rest is still due.
    expect((await act('refund', { paymentId: p.id, amountCents: 1_000 })).body.data).toMatchObject({ status: 'PARTIAL', balanceCents: 6_000, overdue: true });
    expect((await act('refund', { paymentId: p.id, amountCents: 3_000 })).body.data).toMatchObject({ status: 'PARTIAL', balanceCents: 0, overdue: false, refundedCents: 4_000 });

    expect((await view(i.token)).body.data).toMatchObject({ status: 'PARTIAL', balanceCents: 0, overdue: false });
    expect((await call(m, 'get', '/invoices')).body.data[0]).toMatchObject({ id: i.id, balanceCents: 0, overdue: false });
    expect((await call(m, 'get', '/invoices?filter=overdue')).body.data).toEqual([]);
    outbox.length = 0;
    for (const name of ['remind', 'resend']) expect((await act(name)).body.code, name).toBe('STUDIO_INVOICE_NOT_OPEN');
    expect((await act('mark-paid', { amountCents: 100 })).body.code).toBe('STUDIO_INVOICE_NOT_OPEN');
    for (const part of ['BALANCE', 'FULL', 'DEPOSIT']) expect((await pay(i, part)).status, part).toBe(409);
    await runStudioReminders();
    await runStudioOverdue();
    await settle();
    expect(outbox.filter((x) => x.to === m.clientEmail)).toEqual([]);
    expect(await notices(m.id, 'studio.invoice_overdue', i.id)).toBe(0);

    // The page at Stripe was already open when the money went back.
    await done(studio.pay(open, true).sessionId, m.account);
    expect(studio.byUrl(open).refundedCents).toBe(6_000);
    expect(await row(i.id)).toMatchObject({ status: 'PARTIAL', paidCents: 4_000, refundedCents: 4_000 });
    expect((await act('duplicate')).status).toBe(201);
    expect((await act('void')).body.data.status).toBe('VOID');
  });
});

describe('the logo', () => {
  it('must be a JPG or PNG that fits in the PDF', async () => {
    const file = (mime: string, sizeBytes: number) => prisma.studioFile.create({ data: { creatorId: maker.creatorId, name: 'logo', mime, sizeBytes, status: 'READY', storageKey: `studio/${crypto.randomUUID()}` } });
    const use = async (mime: string, size = 1_000) => call(maker, 'patch', '/settings', { logoFileId: (await file(mime, size)).id });
    const webp = await use('image/webp');
    expect([webp.status, webp.body.code, webp.body.message]).toEqual([400, 'STUDIO_FILE_TYPE', 'The logo must be a JPG or PNG image.']);
    expect((await use('image/png', 5 * 1024 * 1024 + 1)).body.code).toBe('STUDIO_FILE_SIZE');
    expect((await prisma.studioProfile.findUnique({ where: { creatorId: maker.creatorId } }))?.logoFileId ?? null).toBeNull();
    const good = (await file('image/png', 1_000)).id;
    await call(maker, 'patch', '/settings', { logoFileId: good });
    expect((await prisma.studioProfile.findUniqueOrThrow({ where: { creatorId: maker.creatorId } })).logoFileId).toBe(good);
    await call(maker, 'patch', '/settings', { logoFileId: null });
  });
});

describe('a percent deposit stays a percent', () => {
  it('follows the total of the draft, also in a copy; an amount stays the same', async () => {
    const d = (await call(maker, 'post', '/invoices', { clientId: maker.clientId, lines: lines(10_000), deposit: { type: 'PERCENT', value: 30 } })).body.data;
    expect(d).toMatchObject({ depositCents: 3_000, deposit: { type: 'PERCENT', value: 30 } });
    const edit = async (id: string, body: object) => (await call(maker, 'patch', `/invoices/${id}`, body)).body.data;
    expect(await edit(d.id, { lines: lines(25_005) })).toMatchObject({ depositCents: 7_502, deposit: { type: 'PERCENT', value: 30 } });
    expect(await edit(d.id, { discountCents: 5_005 })).toMatchObject({ totalCents: 20_000, depositCents: 6_000 });
    expect(await edit(d.id, { lines: [], discountCents: 0 })).toMatchObject({ depositCents: 0, deposit: { type: 'PERCENT', value: 30 } });
    await edit(d.id, { lines: lines(20_000) });
    const s = (await call(maker, 'post', `/invoices/${d.id}/send`)).body.data;
    expect(s).toMatchObject({ status: 'SENT', depositCents: 6_000 });
    const copy = (await call(maker, 'post', `/invoices/${d.id}/duplicate`)).body.data;
    expect(copy).toMatchObject({ depositCents: 6_000, deposit: { type: 'PERCENT', value: 30 } });
    expect(await edit(copy.id, { lines: lines(1_000) })).toMatchObject({ depositCents: 300 });
    expect(await edit(copy.id, { deposit: { type: 'AMOUNT', value: 400 } })).toMatchObject({ deposit: { type: 'AMOUNT', value: 400 } });
    expect(await edit(copy.id, { lines: lines(2_000) })).toMatchObject({ depositCents: 400, deposit: { type: 'AMOUNT', value: 400 } });
    expect(await edit(copy.id, { deposit: null })).toMatchObject({ depositCents: 0, deposit: null });
  });

  it('an invoice whose due date has passed is not sent', async () => {
    const d = (await call(maker, 'post', '/invoices', { clientId: maker.clientId, lines: lines(5_000), dueDate: '2026-01-05' })).body.data;
    const no = await call(maker, 'post', `/invoices/${d.id}/send`);
    expect([no.status, no.body.code]).toEqual([400, 'STUDIO_INVOICE_DUE_PAST']);
    expect(await row(d.id)).toMatchObject({ status: 'DRAFT', number: null });
    await call(maker, 'patch', `/invoices/${d.id}`, { dueDate: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10) });
    expect((await call(maker, 'post', `/invoices/${d.id}/send`)).status).toBe(200);
  });

  it('a repeated contract or invoice draft with the same key is made once', async () => {
    const body = { clientId: maker.clientId, title: 'Content shoot', templateKey: 'CONTENT_SHOOT', fields: {} };
    const send = () => call(maker, 'post', '/contracts', body).set('Idempotency-Key', 'contract-draft-0001');
    const [a, b] = [await send(), await send()];
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await prisma.studioContract.count({ where: { creatorId: maker.creatorId } })).toBe(1);
  });
});

describe('booking deposits use the same checkout', () => {
  it('takes the amount from the request, and a payment after it closed is sent back', async () => {
    const service = await prisma.studioService.create({ data: { creatorId: maker.creatorId, name: 'Portrait', durationMin: 60, priceCents: 20_000, depositPct: 25 } });
    const req = (n: number) => prisma.studioBookingRequest.create({
      data: {
        creatorId: maker.creatorId, serviceId: service.id, serviceName: 'Portrait', durationMin: 60, priceCents: 20_000, depositCents: 5_000, name: 'Bo', email: 'bo@e2e.test',
        startsAt: new Date(Date.now() + DAY), status: 'AWAITING_DEPOSIT', publicToken: `request-token-${n}`, expiresAt: new Date(Date.now() + DAY),
      },
    });
    const a = await req(1);
    const s = studio.pay((await startStudioCheckout({ target: { requestId: a.id }, returnPath: '/book/request/t' })).checkoutUrl);
    expect(s.amountCents).toBe(5_000);
    await done(s.sessionId, maker.account);
    expect((await prisma.studioBookingRequest.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('PENDING');
    await expect(startStudioCheckout({ target: { requestId: a.id }, returnPath: '/x' })).rejects.toMatchObject({ code: 'STUDIO_ALREADY_PAID' });

    const b = await req(2);
    const url = (await startStudioCheckout({ target: { requestId: b.id }, returnPath: '/x' })).checkoutUrl;
    await prisma.studioBookingRequest.update({ where: { id: b.id }, data: { status: 'EXPIRED' } });
    await done(studio.pay(url).sessionId, maker.account);
    expect(studio.byUrl(url).refundedCents).toBe(5_000);
  });
});

describe('jobs and earnings', () => {
  it('each reminder goes out once, in the creator zone, and never for paid or void', async () => {
    const m = await newMaker('lena');
    await prisma.studioProfile.create({ data: { creatorId: m.creatorId, timeZone: 'America/Los_Angeles', reminderDays: [-3, 0, 3] } });
    const due = { dueDate: '2027-06-10' };
    const [open, paid, off] = [await sent(m, 10_000, due), await sent(m, 10_000, due), await sent(m, 10_000, due)];
    await call(m, 'post', `/invoices/${paid.id}/mark-paid`, { amountCents: 10_000 });
    await call(m, 'post', `/invoices/${off.id}/void`);
    await prisma.studioInvoice.updateMany({ where: { creatorId: m.creatorId }, data: { sentAt: new Date('2027-06-01T12:00:00Z') } });
    await prisma.subscription.updateMany({ where: { userId: m.id }, data: { periodEnd: null } });
    outbox.length = 0;
    const mails = () => outbox.filter((x) => x.to === m.clientEmail);
    await runStudioReminders(new Date('2027-06-07T06:00:00Z')); // still June 6 in Los Angeles
    expect(mails()).toHaveLength(0);
    const at = new Date('2027-06-07T17:00:00Z'); // 10:00 on June 7 there
    await Promise.all([runStudioReminders(at), runStudioReminders(at)]);
    await runStudioReminders(at);
    expect(mails()).toHaveLength(1);
    expect(mails()[0].subject).toContain(open.number);
    await runStudioReminders(new Date('2027-06-10T17:00:00Z'));
    expect(mails()).toHaveLength(2);

    await runStudioOverdue(new Date('2027-06-11T06:30:00Z')); // the due day is not over there
    expect((await row(open.id)).overdueToldAt).toBeNull();
    const late = new Date('2027-06-11T17:00:00Z');
    await runStudioOverdue(late);
    await runStudioOverdue(late);
    await settle();
    expect(await notices(m.id, 'studio.invoice_overdue', open.id)).toBe(1);

    await prisma.subscription.updateMany({ where: { userId: m.id }, data: { status: 'EXPIRED' } });
    await runStudioReminders(new Date('2027-06-13T17:00:00Z'));
    expect(mails().filter((x) => x.subject.startsWith('Reminder'))).toHaveLength(2);
  });

  it('one reminder by hand a day', async () => {
    const i = await sent(maker, 10_000);
    expect((await call(maker, 'post', `/invoices/${i.id}/remind`)).status).toBe(200);
    expect((await call(maker, 'post', `/invoices/${i.id}/remind`)).body.code).toBe('STUDIO_REMINDED_TODAY');
  });

  it('adds up Makora, card and manual money, and the CSV matches', async () => {
    const m = await newMaker('rosa');
    await prisma.studioClient.update({ where: { id: m.clientId }, data: { name: '=cmd()' } });
    await prisma.ledgerEntry.create({ data: { userId: m.id, kind: 'TRANSFER', amountCents: 9_000, status: 'DONE' } });
    const a = await sent(m, 10_000);
    await payNow(m, a);
    const p = (await row(a.id)).payments[0];
    await call(m, 'post', `/invoices/${a.id}/refund`, { paymentId: p.id, amountCents: 1_000 });
    const b = await sent(m, 7_000);
    await call(m, 'post', `/invoices/${b.id}/mark-paid`, { amountCents: 2_000 });
    const e = await studioEarnings(m.creatorId, { period: 'month' });
    expect(e).toMatchObject({
      makoraCents: 9_000, studioCents: 8_680, manualCents: 2_000, totalCents: 19_680, waitingCents: 5_000, waitingCount: 1, setAsidePct: 25, setAsideCents: 4_920,
    });
    const csv = (await earningsCsv(m.creatorId, e.from, e.to)).trim().split('\r\n');
    expect(csv).toHaveLength(4);
    expect(csv.join('\n')).toContain(`"'=cmd()",100.00,3.20,10.00,86.80`);
    expect((await call(m, 'get', '/earnings?period=year')).body.data.totalCents).toBe(19_680);
    const s = (await call(m, 'get', '/summary')).body.data;
    expect([s.monthCents, s.waitingCents, s.waitingCount]).toEqual([e.totalCents, e.waitingCents, e.waitingCount]);
    expect(s.monthCents).toBe((await call(m, 'get', '/earnings?period=month')).body.data.totalCents);
    const l = await call(m, 'get', '/invoices?filter=sent');
    expect(l.body.meta.totals).toEqual({ waitingCents: 5_000, paidCents: 11_000 });
  });
});
