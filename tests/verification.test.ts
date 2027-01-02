import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.PERSONA_WEBHOOK_SECRET = 'whsec_test';
});
vi.mock('../src/lib/prisma', async () => ({ prisma: (await import('./helpers/fakePrisma')).fakePrisma }));

import app from '../src/app';
import { fakePrisma, resetFake } from './helpers/fakePrisma';
import { verifyPersonaSignature } from '../src/modules/Verification/verification.persona';
import { PersonaClient } from '../src/modules/Verification/verification.persona';
import {
  mapPersonaStatus,
  nextVerificationStatus,
} from '../src/modules/Verification/verification.service';

const SECRET = 'whsec_test';
const sign = (body: string, t = Math.floor(Date.now() / 1000), secret = SECRET) =>
  `t=${t},v1=${crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;

const event = (id: string, status: string, inquiryId = 'inq_1') =>
  JSON.stringify({
    data: {
      type: 'event',
      id,
      attributes: {
        name: `inquiry.${status}`,
        payload: { data: { type: 'inquiry', id: inquiryId, attributes: { status } } },
      },
    },
  });

const post = (body: string, sig?: string) => {
  const r = request(app).post('/api/v1/verification/webhook').set('Content-Type', 'application/json');
  return (sig ? r.set('Persona-Signature', sig) : r).send(body);
};

let userId: string;
const token = () => jwt.sign({ id: userId, email: 'c@x.io', role: 'CREATOR' }, 'test-access-secret');

beforeEach(async () => {
  resetFake();
  const u = await fakePrisma.user.create({ data: { email: 'c@x.io', handle: 'c', role: 'CREATOR', creatorAccessAt: new Date() } });
  userId = u.id;
  await fakePrisma.creatorProfile.create({
    data: { userId, displayName: 'C', skills: ['photo'], city: 'Austin', payoutReady: true, idStatus: 'NONE' },
  });
  await fakePrisma.idVerification.create({ data: { userId, inquiryId: 'inq_1', status: 'CREATED' } });
});

describe('Persona signature', () => {
  const body = '{"a":1}';
  it('accepts a valid signature', () => {
    expect(verifyPersonaSignature(body, sign(body), SECRET)).toBe(true);
  });
  it('accepts when one of several rotated signatures is valid', () => {
    const t = Math.floor(Date.now() / 1000);
    const header = `${sign(body, t, 'old')} ${sign(body, t)}`;
    expect(verifyPersonaSignature(body, header, SECRET)).toBe(true);
  });
  it('rejects a wrong secret, tampered body or missing header', () => {
    expect(verifyPersonaSignature(body, sign(body, undefined, 'nope'), SECRET)).toBe(false);
    expect(verifyPersonaSignature('{"a":2}', sign(body), SECRET)).toBe(false);
    expect(verifyPersonaSignature(body, undefined, SECRET)).toBe(false);
  });
  it('rejects a stale timestamp', () => {
    const old = Math.floor(Date.now() / 1000) - 3600;
    expect(verifyPersonaSignature(body, sign(body, old), SECRET)).toBe(false);
  });
});

describe('status mapping', () => {
  it('maps Persona statuses', () => {
    expect(mapPersonaStatus('created')).toBe('CREATED');
    expect(mapPersonaStatus('pending')).toBe('CREATED');
    expect(mapPersonaStatus('completed')).toBe('PENDING');
    expect(mapPersonaStatus('needs_review')).toBe('PENDING');
    expect(mapPersonaStatus('approved')).toBe('APPROVED');
    expect(mapPersonaStatus('declined')).toBe('DECLINED');
    expect(mapPersonaStatus('failed')).toBe('NEEDS_RETRY');
    expect(mapPersonaStatus('expired')).toBe('EXPIRED');
    expect(mapPersonaStatus(undefined, 'inquiry.approved')).toBe('APPROVED');
    expect(mapPersonaStatus('weird')).toBeNull();
  });
  it('never moves backwards; decision can only flip approve/decline', () => {
    expect(nextVerificationStatus('APPROVED', 'PENDING')).toBe('APPROVED');
    expect(nextVerificationStatus('APPROVED', 'EXPIRED')).toBe('APPROVED');
    expect(nextVerificationStatus('APPROVED', 'DECLINED')).toBe('DECLINED');
    expect(nextVerificationStatus('PENDING', 'APPROVED')).toBe('APPROVED');
  });
});

describe('POST /verification/webhook', () => {
  it('401 on bad or stale signature, nothing changes', async () => {
    const body = event('evt_1', 'approved');
    expect((await post(body, sign(body, undefined, 'bad'))).status).toBe(401);
    expect((await post(body, sign(body, Math.floor(Date.now() / 1000) - 3600))).status).toBe(401);
    expect((await post(body)).status).toBe(401);
    expect(fakePrisma.user.rows[0].blueCheck).toBe(false);
  });

  it('approved -> VERIFIED + blue check on user and creator profile', async () => {
    const body = event('evt_1', 'approved');
    const res = await post(body, sign(body));
    expect(res.status).toBe(200);
    expect(res.body.data.result).toBe('updated');
    expect(fakePrisma.user.rows[0]).toMatchObject({ idStatus: 'VERIFIED', blueCheck: true });
    expect(fakePrisma.creatorProfile.rows[0].idStatus).toBe('VERIFIED');
    expect(fakePrisma.idVerification.rows[0]).toMatchObject({ status: 'APPROVED', lastEventId: 'evt_1' });
  });

  it('replaying the same event is a no-op', async () => {
    const body = event('evt_1', 'completed');
    await post(body, sign(body));
    const before = { ...fakePrisma.idVerification.rows[0] };
    const res = await post(body, sign(body));
    expect(res.body.data.result).toBe('duplicate');
    expect(fakePrisma.idVerification.rows[0].updatedAt).toEqual(before.updatedAt);
    expect(fakePrisma.webhookEvent.rows).toEqual([expect.objectContaining({ provider: 'persona', id: 'evt_1' })]);
  });

  it('an old event replayed after a newer one is skipped (WebhookEvent)', async () => {
    const pending = event('evt_1', 'completed');
    const approved = event('evt_2', 'approved');
    await post(pending, sign(pending));
    await post(approved, sign(approved));
    const res = await post(pending, sign(pending));
    expect(res.body.data.result).toBe('duplicate');
    expect(fakePrisma.idVerification.rows[0]).toMatchObject({ status: 'APPROVED', lastEventId: 'evt_2' });
    expect(fakePrisma.webhookEvent.rows).toHaveLength(2);
  });

  it('declined -> NEEDS_RETRY for the app with a reason', async () => {
    const body = event('evt_2', 'declined');
    await post(body, sign(body));
    expect(fakePrisma.user.rows[0]).toMatchObject({ idStatus: 'FAILED', blueCheck: false });
    const res = await request(app)
      .get('/api/v1/verification/status')
      .set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('NEEDS_RETRY');
    expect(res.body.data.reason).toMatch(/could not confirm/i);
  });

  it('completed -> IN_REVIEW', async () => {
    const body = event('evt_3', 'completed');
    await post(body, sign(body));
    expect(fakePrisma.user.rows[0].idStatus).toBe('PENDING');
  });
});

describe('POST /verification/session', () => {
  it('creates a Persona inquiry (mocked) and returns the hosted link', async () => {
    fakePrisma.idVerification.rows.length = 0;
    const spy = vi.spyOn(PersonaClient, 'createInquiry').mockResolvedValue({ inquiryId: 'inq_new' });
    const res = await request(app).post('/api/v1/verification/session').set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(200);
    expect(res.body.data.inquiryId).toBe('inq_new');
    expect(res.body.data.link).toContain('inquiry-id=inq_new');
    expect(fakePrisma.idVerification.rows[0]).toMatchObject({ inquiryId: 'inq_new', status: 'CREATED' });
    spy.mockRestore();
  });

  it('409 when already verified', async () => {
    Object.assign(fakePrisma.user.rows[0], { idStatus: 'VERIFIED', blueCheck: true });
    const res = await request(app).post('/api/v1/verification/session').set('Authorization', `Bearer ${token()}`);
    expect(res.status).toBe(409);
  });
});

it('a live creator who loses the ID check is not shown the old opening later', async () => {
  const c = fakePrisma.creatorProfile.rows[0];
  const lose = async (id: string) => { const b = event(id, 'declined'); await post(b, sign(b)); };
  Object.assign(c, { status: 'APPROVED', marketOpen: true, idStatus: 'NONE', openToldAt: new Date() });
  await lose('evt_l1');
  expect(c.openToldAt.getTime()).toBeGreaterThan(0);
  c.idStatus = 'VERIFIED';
  await lose('evt_l2');
  expect(c).toMatchObject({ idStatus: 'FAILED', openToldAt: new Date(0) });
});

describe('creator setup and requireVerifiedCreator', () => {
  it('checklist shows ID missing until verified', async () => {
    // Photo, bio, place and portfolio are done, so only the ID item is left.
    Object.assign(fakePrisma.user.rows[0], { avatarUrl: 'https://cdn.test/me.jpg', lat: 25.78, lng: -80.19 });
    Object.assign(fakePrisma.creatorProfile.rows[0], { bio: 'Wedding photos', _count: { portfolio: 3 } });
    const r1 = await request(app).get('/api/v1/creator/setup-checklist').set('Authorization', `Bearer ${token()}`);
    expect(r1.status).toBe(200);
    expect(r1.body.data.done).toBe(false);
    expect(r1.body.data.items.find((i: any) => i.key === 'id').done).toBe(false);
    const body = event('evt_9', 'approved');
    await post(body, sign(body));
    const r2 = await request(app).get('/api/v1/creator/setup-checklist').set('Authorization', `Bearer ${token()}`);
    expect(r2.body.data.done).toBe(true);
  });

  it('middleware blocks unverified creators and lets verified through', async () => {
    const { default: requireVerifiedCreator } = await import('../src/middlewares/requireVerifiedCreator');
    const run = () =>
      new Promise<any>((resolve) => requireVerifiedCreator({ user: { id: userId } } as any, {} as any, resolve));
    expect((await run())?.statusCode).toBe(403);
    Object.assign(fakePrisma.user.rows[0], { idStatus: 'VERIFIED', blueCheck: true });
    expect(await run()).toBeUndefined();
  });
});
