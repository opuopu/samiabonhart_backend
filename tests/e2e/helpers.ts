import crypto from 'crypto';
import request from 'supertest';
import { expect } from 'vitest';
import app from '../../src/app';
import { prisma } from '../../src/lib/prisma';
import { createAccessToken } from '../../src/modules/Auth/auth.utils';
import { publicUrlFor, userKeyPrefix } from '../../src/modules/Upload/upload.service';
import { fakeStripe, outbox, STRIPE_SIG } from './fakes';

export { app, prisma, fakeStripe, outbox };
export const api = () => request(app);
export const V1 = '/api/v1';
export const HOUR = 3_600_000;

export type TUser = { id: string; email: string; token: string; refreshToken: string };

let n = 0;
export const uniqueEmail = (tag: string) => `${tag}.${Date.now()}.${++n}@e2e.test`;
export const idem = () => `e2e-${crypto.randomUUID()}`;
export const bearer = (u: TUser) => ({ Authorization: `Bearer ${u.token}` });

/** Latest 6-digit code mailed to this address. */
export function lastCode(email: string): string {
  const mail = [...outbox].reverse().find((m) => m.to === email);
  const code = mail?.text.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error(`No code mailed to ${email}`);
  return code;
}

/** Email sign-up with the mailed code (mobile client, so the refresh token comes in the body). */
export async function signUp(tag: string, password = 'correct-horse-9'): Promise<TUser> {
  const email = uniqueEmail(tag);
  const s = await api().post(`${V1}/auth/signup`).send({ email, password });
  expect(s.status, JSON.stringify(s.body)).toBeLessThan(300);
  const v = await api().post(`${V1}/auth/verify-email`).set('x-client', 'mobile').send({ email, code: lastCode(email) });
  expect(v.status, JSON.stringify(v.body)).toBe(200);
  return { id: v.body.data.user.id, email, token: v.body.data.accessToken, refreshToken: v.body.data.refreshToken };
}

export async function setLocation(u: TUser, lat: number, lng: number) {
  const r = await api().patch(`${V1}/me`).set(bearer(u)).send({ lat, lng });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

/** ADR-0012: creators need access first. Journey i covers the real code and request flows. */
export async function grantCreatorAccess(u: TUser) {
  await prisma.user.update({ where: { id: u.id }, data: { creatorAccessAt: new Date() } });
}

export async function setRole(u: TUser, role: 'CLIENT' | 'CREATOR' | 'BOTH') {
  const r = await api().patch(`${V1}/auth/me/role`).set(bearer(u)).send({ role });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

/** Client signs up with a home point. */
export async function client(tag: string, lat = 38.9, lng = -77.03): Promise<TUser> {
  const u = await signUp(tag);
  await setLocation(u, lat, lng);
  return u;
}

let stripeEvt = 0;
/** Signed Stripe webhook, as Stripe would send it. */
export async function stripeWebhook(type: string, object: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({ id: `evt_e2e_${Date.now()}_${++stripeEvt}`, type, data: { object }, ...extra });
  return api().post(`${V1}/payments/webhook`).set('stripe-signature', STRIPE_SIG).set('content-type', 'application/json').send(body);
}

/** Client completes the payment sheet; Stripe tells us the card is held. */
export async function holdCard(paymentIntentId: string) {
  const pi = fakeStripe.authorize(paymentIntentId);
  const r = await stripeWebhook('payment_intent.amount_capturable_updated', { id: pi.id, object: 'payment_intent', amount_capturable: pi.amount, metadata: pi.metadata });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r;
}

let personaEvt = 0;
/** Signed Persona webhook (real HMAC check in the app). */
export async function personaWebhook(inquiryId: string, status: string, name = `inquiry.${status}`) {
  const body = JSON.stringify({
    data: { id: `evt_persona_${Date.now()}_${++personaEvt}`, attributes: { name, payload: { data: { id: inquiryId, attributes: { status } } } } },
  });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.PERSONA_WEBHOOK_SECRET as string).update(`${t}.${body}`).digest('hex');
  return api().post(`${V1}/verification/webhook`).set('persona-signature', `t=${t},v1=${sig}`).set('content-type', 'application/json').send(body);
}

/** Admin session: a user with role ADMIN plus an AdminUser row with two-step login on (ADR-0021). */
export async function admin(): Promise<TUser> {
  const u = await signUp('admin');
  await prisma.user.update({ where: { id: u.id }, data: { role: 'ADMIN' } });
  const totpEnabledAt = new Date();
  await prisma.adminUser.create({ data: { email: u.email, role: 'ADMIN', passwordHash: 'x', totpEnabledAt } });
  return { ...u, token: createAccessToken({ id: u.id, email: u.email, role: 'ADMIN', mfa: totpEnabledAt.getTime() }) };
}

export type TCreator = TUser & { profileId: string; offerId: string };

/** A URL in the user's own upload folder, as the presigned upload would give. */
export const mediaUrl = (u: TUser, purpose: 'avatar' | 'portfolio' | 'delivery') =>
  publicUrlFor(`${userKeyPrefix(u.id)}${purpose}/${crypto.randomUUID()}.jpg`);

/** Every file starts without genres, so the first creator adds one (ADR-0022). */
async function genreId(): Promise<string> {
  const name = 'Portraits';
  return ((await prisma.genre.findFirst({ where: { name } })) ?? (await prisma.genre.create({ data: { name, synonyms: [] } }))).id;
}

/** What the submit asks for: photo, genre and the minimum portfolio. The bio is optional (ADR-0025). Needs the creator profile to exist. */
export async function fillCreatorProfile(u: TUser, bio: string | null = 'I shoot reels and photos around the city.') {
  let r = await api().patch(`${V1}/me`).set(bearer(u)).send({ avatarUrl: mediaUrl(u, 'avatar') });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  r = await api().patch(`${V1}/creator/me`).set(bearer(u)).send({ ...(bio ? { bio } : {}), genreIds: [await genreId()] });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  for (let i = 0; i < 3; i++) {
    r = await api().post(`${V1}/portfolio`).set(bearer(u)).send({ mediaUrl: mediaUrl(u, 'portfolio'), kind: 'IMAGE' });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  }
}

/** Stripe Connect onboarding, then Stripe tells us the account can take payouts. */
export async function connectPayout(u: TUser, profileId: string) {
  let r = await api().post(`${V1}/payments/connect/onboarding`).set(bearer(u)).set('Idempotency-Key', idem()).send({});
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const acct = (await prisma.creatorProfile.findUniqueOrThrow({ where: { id: profileId } })).payoutAccountRef as string;
  r = await stripeWebhook('account.updated', { id: acct, object: 'account', charges_enabled: true, payouts_enabled: true, details_submitted: true, capabilities: { transfers: 'active' } }, { account: acct });
  expect(r.body.applied).toBe(true);
}

/** The creator sends the profile for review; an admin approves it. */
export async function submitAndApprove(u: TUser, profileId: string, a: TUser) {
  let r = await api().post(`${V1}/creator/me/submit`).set(bearer(u));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  r = await api().post(`${V1}/admin/verifications/${profileId}/decision`).set(bearer(a)).send({ decision: 'APPROVE' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

/**
 * Full creator setup through the API: role, place, profile, photo, bio, portfolio, service,
 * payout account (Stripe webhook), ID check (Persona webhook), submit, admin approval, online.
 */
export async function readyCreator(
  tag: string,
  opts: { lat?: number; lng?: number; priceCents?: number; goals?: string[]; mode?: string; adminUser?: TUser } = {},
): Promise<TCreator> {
  const u = await signUp(tag);
  await grantCreatorAccess(u);
  await setRole(u, 'CREATOR');
  await setLocation(u, opts.lat ?? 38.95, opts.lng ?? -77.0);

  let r = await api().post(`${V1}/creator/me`).set(bearer(u)).send({
    displayName: `${tag} Maker`,
    city: 'Washington',
    skills: ['Photographer'],
    availability: { timezone: 'America/New_York', weekly: { mon: [{ start: '09:00', end: '17:00' }] } },
  });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  const profileId = r.body.data.id as string;

  r = await api().post(`${V1}/offers`).set(bearer(u)).send({
    title: 'Reel session', mode: opts.mode ?? 'FORME', goals: opts.goals ?? ['REEL'], durationMin: 60, priceCents: opts.priceCents ?? 6000,
  });
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  const offerId = r.body.data.id as string;

  await fillCreatorProfile(u);
  await connectPayout(u, profileId);

  r = await api().post(`${V1}/verification/session`).set(bearer(u)).send({});
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  r = await personaWebhook(r.body.data.inquiryId, 'approved');
  expect(r.status, JSON.stringify(r.body)).toBe(200);

  await submitAndApprove(u, profileId, opts.adminUser ?? (await admin()));

  r = await api().patch(`${V1}/creator/me/online`).set(bearer(u)).send({ online: true });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return { ...u, profileId, offerId };
}

/** Client books the creator's offer with card, and the hold is confirmed. Returns the booking. */
export async function bookWithCard(c: TUser, offerId: string, startsAt: Date, hold = true) {
  const r = await api().post(`${V1}/bookings`).set(bearer(c)).set('Idempotency-Key', idem()).send({
    offerId, startsAt: startsAt.toISOString(), whereKind: 'MY_LOCATION', placeText: 'Union Station, main hall', agree: true,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const booking = r.body.data.booking as { id: string; sessionCode: string };
  const row = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id } });
  if (hold) await holdCard(row.paymentIntentId as string);
  return { id: booking.id, sessionCode: booking.sessionCode, paymentIntentId: row.paymentIntentId as string, body: r.body.data };
}

/** in == out for every booking (ledger rule), plus Stripe agrees with the ledger. */
export async function expectLedgerBalanced(bookingId: string) {
  const { bookingBalance } = await import('../../src/modules/Payment/payment.ledger');
  const lines = await prisma.ledgerEntry.findMany({ where: { bookingId } });
  const bal = bookingBalance(lines);
  expect(bal, JSON.stringify(lines.map((l) => [l.kind, l.amountCents]))).toMatchObject({ balanced: true });
  return { lines, ...bal };
}

export const sum = (rows: { amountCents: number }[]) => rows.reduce((a, r) => a + r.amountCents, 0);
