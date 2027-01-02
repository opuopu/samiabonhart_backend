/* eslint-disable @typescript-eslint/no-explicit-any */
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDb, makeProvider, table } from './booking/fakes';

// Plus and a checked ID are needed to join. Whoever has a seat keeps the page, the group chat and the way out.

const h = vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-secret';
  return { db: null as any, plus: new Set<string>() };
});
vi.mock('../src/lib/prisma', () => ({ prisma: new Proxy({}, { get: (_t, k) => h.db[k] }) }));
vi.mock('../src/lib/notify', () => ({ notify: vi.fn().mockResolvedValue(null) }));
vi.mock('../src/lib/plus', async (real) => ({ ...(await real<object>()), isPlus: vi.fn(async (id: string) => h.plus.has(id)) }));

import app from '../src/app';
import { clearBusinessRuleCache } from '../src/lib/businessRules';
import { setPaymentProvider } from '../src/modules/Payment/payment.provider';

const inH = (n: number) => new Date(Date.now() + n * 3_600_000);
const call = (method: 'get' | 'post' | 'put' | 'delete', path: string, who: string, body?: object) =>
  request(app)[method](`/api/v1/meetups${path}`).set('Authorization', `Bearer ${jwt.sign({ id: who }, 'test-secret')}`).send(body);
const seat = (userId: string, paymentStatus: string, meetupId = 'walk') =>
  h.db.meetupRsvp.create({ data: { meetupId, userId, paymentStatus, ...(paymentStatus === 'FREE' ? {} : { amountCents: 1500, paymentIntentId: `pi_${userId}_${meetupId}` }) } });
const refunds = () => h.db.ledgerEntry.rows.filter((r: any) => r.kind === 'REFUND').map((r: any) => [r.userId, r.amountCents]);

beforeEach(async () => {
  const db: any = makeDb();
  const rsvps = table('meetupRsvp', () => ({ paymentStatus: 'FREE', amountCents: 0, paymentIntentId: null, changedAt: null }));
  const find = rsvps.findUnique.bind(rsvps);
  rsvps.findUnique = ({ where }: any) => find({ where: where.meetupId_userId ?? where });
  const meetups = table('meetup', () => ({ cancelledAt: null, approved: true, capacity: 5, priceCents: 1500, placeText: 'Bayfront Park', title: 'Old town colour walk' }));
  const one = meetups.findUnique.bind(meetups);
  meetups.findUnique = async (q: any) => {
    const m = await one(q);
    return m && q.select?.rsvps
      ? { ...m, host: { handle: 'leo', displayName: 'Leo Grant', avatarUrl: null }, rsvps: rsvps.rows.filter((r: any) => r.meetupId === m.id).map((r: any) => ({ ...r, user: { id: r.userId } })) }
      : m;
  };
  const chat = table('meetupChatMessage');
  const messages = chat.findMany.bind(chat);
  chat.findMany = async (q: any) => (await messages({ where: q.where })).map((r: any) => ({ ...r, sender: { handle: r.senderId, displayName: null, avatarUrl: null, privateBrowsing: false, deletedAt: null } }));
  Object.assign(db, { meetup: meetups, meetupRsvp: rsvps, meetupChatMessage: chat });
  h.db = db;
  h.plus = new Set(['host']);
  clearBusinessRuleCache();
  setPaymentProvider(makeProvider());
  for (const [key, value] of Object.entries({ MEETUP_CHAT_OPEN_DAYS: 7, SIGNUP_AREA_LIMIT: false })) await db.businessRule.create({ data: { key, value } });
  await db.user.create({ data: { id: 'host', role: 'CREATOR', idStatus: 'VERIFIED', blueCheck: true } });
  // Nobody here has Plus any more, and the ID check of Ann was taken back.
  await db.user.create({ data: { id: 'ann', role: 'CLIENT', idStatus: 'FAILED', blueCheck: false } });
  await db.user.create({ data: { id: 'ben', role: 'CLIENT', idStatus: 'VERIFIED', blueCheck: true } });
  await db.meetup.create({ data: { id: 'walk', hostId: 'host', startsAt: inH(72) } });
  await db.meetup.create({ data: { id: 'soon', hostId: 'host', startsAt: inH(3) } });
});

describe('without Plus and without a checked ID', () => {
  it.each(['PAID', 'FREE'])('a %s seat keeps the page, the chat and the way out', async (status) => {
    await seat('ann', status);
    expect((await call('get', '/walk', 'ann')).body.data).toMatchObject({ id: 'walk', myRsvp: { paymentStatus: status } });
    expect((await call('post', '/walk/chat', 'ann', { body: 'See you there' })).body.data.sent).toBe(true);
    expect((await call('get', '/walk/chat', 'ann')).status).toBe(200);
    const left = await call('delete', '/walk/rsvp', 'ann');
    expect([left.status, left.body.data.refundCents]).toEqual([200, status === 'PAID' ? 1500 : 0]);
    expect(refunds()).toEqual(status === 'PAID' ? [['ann', 1500]] : []);
    // The seat is gone, so the normal gate is back.
    expect((await call('get', '/walk', 'ann')).status).toBe(403);
    expect((await call('get', '/walk/chat', 'ann')).status).toBe(403);
    expect((await call('put', '/walk/rsvp', 'ann')).status).toBe(403);
  });

  it('a late one leaves by the normal rule: nothing back', async () => {
    await seat('ann', 'PAID', 'soon');
    expect((await call('get', '/soon', 'ann')).body.data.refund).toMatchObject({ nowCents: 0 });
    expect((await call('delete', '/soon/rsvp', 'ann')).body.data.refundCents).toBe(0);
    expect(refunds()).toEqual([]);
  });

  it('a seat in one meetup opens no other one, and joining still needs Plus and the ID', async () => {
    await seat('ann', 'PAID');
    for (const [method, path] of [['get', '/soon'], ['get', '/soon/chat'], ['put', '/soon/rsvp']] as const) expect((await call(method, path, 'ann')).status).toBe(403);
    h.plus.add('ann');
    expect((await call('put', '/soon/rsvp', 'ann')).body.message).toContain('Verify your ID');
  });

  it('who never joined, did not pay, or gave the seat up sees the gate', async () => {
    expect((await call('get', '/walk', 'ben')).status).toBe(403);
    await seat('ben', 'PENDING');
    expect((await call('get', '/walk', 'ben')).status).toBe(403);
    await seat('ann', 'REFUNDED');
    expect((await call('get', '/walk', 'ann')).status).toBe(403);
    await h.db.meetup.update({ where: { id: 'walk' }, data: { cancelledAt: new Date() } });
    // Refunded because it was cancelled: the page says so.
    expect((await call('get', '/walk', 'ann')).body.data.cancelled).toBe(true);
    expect((await call('get', '/walk/chat', 'ann')).status).toBe(403);
  });
});

describe('blocked and removed people', () => {
  it('a block hides the meetup, but not from who has a seat', async () => {
    h.plus = new Set(['host', 'ann', 'ben']);
    await h.db.block.create({ data: { blockerId: 'host', blockedId: 'ann' } });
    await h.db.block.create({ data: { blockerId: 'host', blockedId: 'ben' } });
    await seat('ann', 'PAID');
    expect((await call('get', '/walk', 'ann')).status).toBe(200);
    expect((await call('get', '/walk', 'ben')).status).toBe(404);
  });

  it('who lost meetups has no chat, and can still leave', async () => {
    await h.db.strike.create({ data: { userId: 'ann', level: 'REMOVAL', liftedAt: null } });
    await seat('ann', 'PAID');
    expect((await call('get', '/walk/chat', 'ann')).status).toBe(403);
    expect((await call('post', '/walk/chat', 'ann', { body: 'Hello' })).status).toBe(403);
    expect((await call('delete', '/walk/rsvp', 'ann')).body.data.refundCents).toBe(1500);
  });
});
