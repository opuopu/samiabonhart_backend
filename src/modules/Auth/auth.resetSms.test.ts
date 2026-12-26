/* eslint-disable no-unused-vars, @typescript-eslint/no-explicit-any */
import cookieParser from 'cookie-parser';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
  process.env.JWT_ACCESS_EXPIRES_IN = '15m';
  process.env.JWT_REFRESH_EXPIRES_IN = '30d';
  process.env.BCRYPT_SALT_ROUND = '4';
  process.env.RESEND_API_KEY = '';
  process.env.SITE_URL = 'https://getmakora.test';
  process.env.TWILIO_ACCOUNT_SID = 'AC_test';
  process.env.TWILIO_AUTH_TOKEN = 'twilio-secret';
  process.env.TWILIO_VERIFY_SERVICE_SID = 'VA_test';
});

// ---- In-memory fake of the Prisma client parts these flows use ----
type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  users: [] as Row[],
  codes: [] as Row[],
  tokens: [] as Row[],
  resets: [] as Row[],
  sms: [] as Row[],
  sent: [] as { to: string; text: string; html?: string }[],
}));

vi.mock('../../lib/email', () => ({
  sendEmail: vi.fn(async (m: { to: string; text: string; html?: string }) => {
    db.sent.push(m);
  }),
}));

vi.mock('../CreatorAccess/creatorAccess.service', () => ({
  accessFor: async () => null,
  assertCreatorAccess: async () => undefined,
}));

vi.mock('../../lib/prisma', () => {
  let seq = 0;
  const test = (have: any, want: any) => {
    if (want && typeof want === 'object' && !(want instanceof Date)) {
      if ('in' in want) return want.in.includes(have);
      if ('not' in want) return have !== want.not;
      if ('gte' in want) return have >= want.gte;
      if ('lt' in want) return have < want.lt;
    }
    return (have ?? null) === want;
  };
  const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => test(row[k], v));
  const apply = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && !(v instanceof Date) && 'increment' in v) row[k] = (row[k] ?? 0) + v.increment;
      else if (v !== undefined) row[k] = v;
    }
    return row;
  };
  const newest = (rows: Row[]) => [...rows].sort((a, b) => b.createdAt - a.createdAt || b.n - a.n)[0] ?? null;
  const table = (rows: Row[], defaults: () => Row) => ({
    create: async ({ data }: Row) => {
      const row = { id: `r${++seq}`, n: seq, createdAt: new Date(), ...defaults(), ...data };
      rows.push(row);
      return row;
    },
    findUnique: async ({ where }: Row) => rows.find((r) => matches(r, where)) ?? null,
    findFirst: async ({ where }: Row) => newest(rows.filter((r) => matches(r, where))),
    count: async ({ where }: Row) => rows.filter((r) => matches(r, where)).length,
    update: async ({ where, data }: Row) => apply(rows.find((r) => matches(r, where))!, data),
    updateMany: async ({ where, data }: Row) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => apply(r, data));
      return { count: hit.length };
    },
  });
  const prisma = {
    user: table(db.users, () => ({
      passwordHash: null, emailVerifiedAt: null, birthday: null, displayName: null, avatarUrl: null, role: 'CLIENT',
      acceptedTermsAt: null, termsVersion: null, deletedAt: null, suspendedAt: null, phone: null,
      phoneVerifiedAt: null, marketingOptIn: false, marketingOptInAt: null,
    })),
    authCode: table(db.codes, () => ({ attempts: 0, usedAt: null })),
    refreshToken: table(db.tokens, () => ({ revokedAt: null })),
    passwordResetToken: table(db.resets, () => ({ usedAt: null })),
    smsChallenge: table(db.sms, () => ({ attempts: 0, usedAt: null, ip: null })),
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
  };
  return { prisma };
});

import globalErrorHandler from '../../middlewares/globalErrorhandler';
import { RESET_TOKEN_TTL_MS, SMS_MAX_ATTEMPTS, SMS_MAX_PER_IP, SMS_MAX_PER_PHONE } from './auth.constant';
import { AuthRoutes } from './auth.route';

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/v1/auth', AuthRoutes);
app.use(globalErrorHandler);

const api = (path: string) => request(app).post(`/api/v1/auth/${path}`).set('x-client', 'mobile');
const sha256 = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

const lastMail = (email: string) => [...db.sent].reverse().find((m) => m.to === email);
const lastCode = (email: string) => /code\D*(\d{6})\b/i.exec(lastMail(email)?.text ?? '')?.[1] as string;
const lastToken = (email: string) =>
  /https:\/\/getmakora\.test\/reset-password\?token=([A-Za-z0-9_-]+)/.exec(lastMail(email)?.text ?? '')?.[1] as string;

/** A verified account with a session. */
const account = async (email = 'ana@example.com', password = 'secret123') => {
  await api('signup').send({ email, password }).expect(201);
  const res = await api('verify-email').send({ email, code: lastCode(email) }).expect(200);
  return res.body.data as { accessToken: string; refreshToken: string; user: Row };
};

/** Lets a second request through the one-minute wait. */
const skipCooldown = (rows: Row[]) => rows.forEach((r) => (r.createdAt = new Date(r.createdAt.getTime() - 61_000)));

// ---- Twilio Verify, faked at fetch ----
const twilio = { code: '424242', calls: [] as { url: string; form: URLSearchParams; auth: string }[] };
const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
  const form = new URLSearchParams(init.body as string);
  twilio.calls.push({ url, form, auth: (init.headers as Record<string, string>).Authorization });
  if (url.endsWith('/Verifications')) return new Response(JSON.stringify({ status: 'pending' }), { status: 201 });
  const ok = form.get('Code') === twilio.code;
  return new Response(JSON.stringify({ status: ok ? 'approved' : 'pending' }), { status: 200 });
});
const sends = () => twilio.calls.filter((c) => c.url.endsWith('/Verifications'));
const checks = () => twilio.calls.filter((c) => c.url.endsWith('/VerificationCheck'));

const PHONE = '+13055550142';

/** An account whose owner proved the number. */
const accountWithPhone = async (email = 'ana@example.com', phone = PHONE) => {
  const s = await account(email);
  const auth = { Authorization: `Bearer ${s.accessToken}` };
  await api('me/phone/start').set(auth).send({ phone }).expect(200);
  await api('me/phone/verify').set(auth).send({ phone, code: twilio.code }).expect(200);
  db.sms.length = 0;
  twilio.calls.length = 0;
  return s;
};

beforeEach(() => {
  for (const rows of [db.users, db.codes, db.tokens, db.resets, db.sms, db.sent, twilio.calls]) rows.length = 0;
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('password reset link', () => {
  it('emails a link and a code, and stores only the hash of the token', async () => {
    await account();
    await api('forgot-password').send({ email: 'Ana@Example.com' }).expect(200);
    const token = lastToken('ana@example.com');
    expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    expect(lastCode('ana@example.com')).toMatch(/^\d{6}$/);
    expect(lastMail('ana@example.com')?.html).toContain(`/reset-password?token=${token}`);
    expect(db.resets).toHaveLength(1);
    expect(db.resets[0].tokenHash).toBe(sha256(token));
    expect(JSON.stringify(db.resets)).not.toContain(token);
    const ttl = db.resets[0].expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(RESET_TOKEN_TTL_MS - 5000);
    expect(ttl).toBeLessThanOrEqual(RESET_TOKEN_TTL_MS);
  });

  it('sets the password once, logs out every device and then refuses the same link', async () => {
    const s = await account();
    await api('forgot-password').send({ email: 'ana@example.com' }).expect(200);
    const token = lastToken('ana@example.com');
    const code = lastCode('ana@example.com');
    await api('reset-password-with-token').send({ token, password: 'newsecret1' }).expect(200);
    await api('login').send({ email: 'ana@example.com', password: 'secret123' }).expect(401);
    await api('login').send({ email: 'ana@example.com', password: 'newsecret1' }).expect(200);
    await api('refresh-token').send({ refreshToken: s.refreshToken }).expect(401);
    // Single use, and the code from the same email is closed with it.
    await api('reset-password-with-token').send({ token, password: 'thirdsecret1' }).expect(400);
    await api('reset-password').send({ email: 'ana@example.com', code, password: 'thirdsecret1' }).expect(400);
    await api('login').send({ email: 'ana@example.com', password: 'newsecret1' }).expect(200);
  });

  it('lets only one of two parallel uses of a link through', async () => {
    await account();
    await api('forgot-password').send({ email: 'ana@example.com' }).expect(200);
    const token = lastToken('ana@example.com');
    const res = await Promise.all([
      api('reset-password-with-token').send({ token, password: 'parallel-one1' }),
      api('reset-password-with-token').send({ token, password: 'parallel-two2' }),
    ]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 400]);
  });

  it('refuses an expired link', async () => {
    await account();
    await api('forgot-password').send({ email: 'ana@example.com' }).expect(200);
    db.resets[0].expiresAt = new Date(Date.now() - 1000);
    const res = await api('reset-password-with-token').send({ token: lastToken('ana@example.com'), password: 'newsecret1' });
    expect(res.status).toBe(400);
    await api('login').send({ email: 'ana@example.com', password: 'secret123' }).expect(200);
  });

  it('refuses unknown and malformed tokens with the same answer', async () => {
    await account();
    const unknown = crypto.randomBytes(32).toString('base64url');
    const a = await api('reset-password-with-token').send({ token: unknown, password: 'newsecret1' });
    const b = await api('reset-password-with-token').send({ token: 'short', password: 'newsecret1' });
    expect([a.status, b.status]).toEqual([400, 400]);
    // The raw hash from a leaked table is not a token.
    await api('forgot-password').send({ email: 'ana@example.com' }).expect(200);
    await api('reset-password-with-token').send({ token: db.resets[0].tokenHash, password: 'newsecret1' }).expect(400);
  });

  it('a newer request closes the older link', async () => {
    await account();
    await api('forgot-password').send({ email: 'ana@example.com' }).expect(200);
    const first = lastToken('ana@example.com');
    skipCooldown(db.codes);
    await api('forgot-password').send({ email: 'ana@example.com' }).expect(200);
    const second = lastToken('ana@example.com');
    expect(second).not.toBe(first);
    await api('reset-password-with-token').send({ token: first, password: 'newsecret1' }).expect(400);
    await api('reset-password-with-token').send({ token: second, password: 'newsecret1' }).expect(200);
  });

  it('a reset by code closes the link from the same email', async () => {
    await account();
    await api('forgot-password').send({ email: 'ana@example.com' }).expect(200);
    const token = lastToken('ana@example.com');
    await api('reset-password').send({ email: 'ana@example.com', code: lastCode('ana@example.com'), password: 'newsecret1' }).expect(200);
    await api('reset-password-with-token').send({ token, password: 'othersecret1' }).expect(400);
  });

  it('answers the same for a known email, an unknown email and a repeat inside the wait', async () => {
    await account();
    const mailsBefore = db.sent.length;
    const known = await api('forgot-password').send({ email: 'ana@example.com' });
    const again = await api('forgot-password').send({ email: 'ana@example.com' });
    const unknown = await api('forgot-password').send({ email: 'nobody@example.com' });
    for (const r of [again, unknown]) {
      expect(r.status).toBe(known.status);
      expect(r.body).toEqual(known.body);
    }
    // One email for the real account, none for the repeat or the stranger, and no token for the stranger.
    expect(db.sent.length).toBe(mailsBefore + 1);
    expect(db.resets).toHaveLength(1);
  });

  it('does not reset a deleted account', async () => {
    await account();
    await api('forgot-password').send({ email: 'ana@example.com' }).expect(200);
    db.users[0].deletedAt = new Date();
    await api('reset-password-with-token').send({ token: lastToken('ana@example.com'), password: 'newsecret1' }).expect(400);
  });
});

describe('launch news box', () => {
  it('is off by default and keeps the time when ticked', async () => {
    await api('signup').send({ email: 'a@example.com', password: 'secret123' }).expect(201);
    await api('signup').send({ email: 'b@example.com', password: 'secret123', marketingOptIn: true }).expect(201);
    const [a, b] = db.users;
    expect([a.marketingOptIn, a.marketingOptInAt]).toEqual([false, null]);
    expect(b.marketingOptIn).toBe(true);
    expect(b.marketingOptInAt).toBeInstanceOf(Date);
    await api('signup').send({ email: 'c@example.com', password: 'secret123', marketingOptIn: 'yes' }).expect(400);
  });
});

describe('log in with a text code', () => {
  it('reports if the feature is on', async () => {
    const on = await request(app).get('/api/v1/auth/config').expect(200);
    expect(on.body.data).toEqual({ smsLogin: true });
    const sid = process.env.TWILIO_VERIFY_SERVICE_SID;
    process.env.TWILIO_VERIFY_SERVICE_SID = '';
    try {
      const off = await request(app).get('/api/v1/auth/config').expect(200);
      expect(off.body.data).toEqual({ smsLogin: false });
      await api('sms/start').send({ phone: PHONE }).expect(404);
      await api('sms/verify').send({ phone: PHONE, code: twilio.code }).expect(404);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      process.env.TWILIO_VERIFY_SERVICE_SID = sid;
    }
  });

  it('saves a number only after its code is confirmed', async () => {
    const s = await account();
    const auth = { Authorization: `Bearer ${s.accessToken}` };
    await api('me/phone/start').send({ phone: PHONE }).expect(401);
    await api('me/phone/start').set(auth).send({ phone: '+1 (305) 555-0142' }).expect(200);
    expect(db.users[0].phone).toBeNull();
    await api('me/phone/verify').set(auth).send({ phone: PHONE, code: '000000' }).expect(400);
    expect(db.users[0].phone).toBeNull();
    const res = await api('me/phone/verify').set(auth).send({ phone: PHONE, code: twilio.code }).expect(200);
    expect(res.body.data).toMatchObject({ phone: PHONE, phoneVerified: true });
    expect(db.users[0].phoneVerifiedAt).toBeInstanceOf(Date);
    // Twilio got the number in E.164 form and basic auth from the env values.
    expect(sends()[0].form.get('To')).toBe(PHONE);
    expect(sends()[0].url).toBe('https://verify.twilio.com/v2/Services/VA_test/Verifications');
    expect(sends()[0].auth).toBe(`Basic ${Buffer.from('AC_test:twilio-secret').toString('base64')}`);
  });

  it('moves a number to the account that proved it last', async () => {
    await accountWithPhone('ana@example.com');
    await accountWithPhone('ben@example.com');
    const [ana, ben] = db.users;
    expect([ana.phone, ana.phoneVerifiedAt]).toEqual([null, null]);
    expect(ben.phone).toBe(PHONE);
  });

  it('logs in the owner of a verified number', async () => {
    const s = await accountWithPhone();
    await api('sms/start').send({ phone: '+1 305 555 0142' }).expect(200);
    expect(sends()).toHaveLength(1);
    const res = await api('sms/verify').send({ phone: PHONE, code: twilio.code }).expect(200);
    expect(res.body.data.user.id).toBe(s.user.id);
    expect(res.body.data.accessToken).toBeTruthy();
    expect(res.body.data.refreshToken).toBeTruthy();
    // The code works once.
    await api('sms/verify').send({ phone: PHONE, code: twilio.code }).expect(400);
  });

  it('refuses a wrong code and does not start a session', async () => {
    await accountWithPhone();
    const sessions = db.tokens.length;
    await api('sms/start').send({ phone: PHONE }).expect(200);
    const res = await api('sms/verify').send({ phone: PHONE, code: '000000' });
    expect(res.status).toBe(400);
    expect(res.body.data ?? null).toBeNull();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(db.tokens.length).toBe(sessions);
  });

  it('locks a text after 5 wrong codes, even for the right one', async () => {
    await accountWithPhone();
    await api('sms/start').send({ phone: PHONE }).expect(200);
    for (let i = 0; i < SMS_MAX_ATTEMPTS; i++) {
      await api('sms/verify').send({ phone: PHONE, code: '000000' }).expect(400);
    }
    const asked = checks().length;
    await api('sms/verify').send({ phone: PHONE, code: twilio.code }).expect(429);
    // Twilio is not asked again once the limit is reached.
    expect(checks().length).toBe(asked);
  });

  it('counts parallel guesses against the same limit', async () => {
    await accountWithPhone();
    await api('sms/start').send({ phone: PHONE }).expect(200);
    const res = await Promise.all(
      Array.from({ length: SMS_MAX_ATTEMPTS + 3 }, () => api('sms/verify').send({ phone: PHONE, code: '000000' })),
    );
    expect(res.filter((r) => r.status === 400)).toHaveLength(SMS_MAX_ATTEMPTS);
    expect(res.filter((r) => r.status === 429)).toHaveLength(3);
    expect(checks()).toHaveLength(SMS_MAX_ATTEMPTS);
  });

  it('answers the same for a number without an account, and texts nobody', async () => {
    await accountWithPhone();
    const known = await api('sms/start').send({ phone: PHONE });
    const unknown = await api('sms/start').send({ phone: '+13055550199' });
    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    expect(sends().map((c) => c.form.get('To'))).toEqual([PHONE]);
    // Even the right code logs nobody in, and Twilio is not asked.
    await api('sms/verify').send({ phone: '+13055550199', code: twilio.code }).expect(400);
    expect(checks()).toHaveLength(0);
  });

  it('does not log in by a number that was never proven, or admin, suspended and deleted accounts', async () => {
    await accountWithPhone();
    const user = db.users[0];
    const tryLogin = async () => {
      db.sms.length = 0;
      twilio.calls.length = 0;
      await api('sms/start').send({ phone: PHONE }).expect(200);
      const res = await api('sms/verify').send({ phone: PHONE, code: twilio.code });
      return [res.status, twilio.calls.length];
    };
    user.phoneVerifiedAt = null;
    expect(await tryLogin()).toEqual([400, 0]);
    user.phoneVerifiedAt = new Date();
    for (const change of [{ role: 'ADMIN' }, { suspendedAt: new Date() }, { deletedAt: new Date() }]) {
      Object.assign(user, change);
      expect(await tryLogin()).toEqual([400, 0]);
      Object.assign(user, { role: 'CLIENT', suspendedAt: null, deletedAt: null });
    }
    expect((await tryLogin())[0]).toBe(200);
  });

  it('makes a number wait a minute between texts', async () => {
    await accountWithPhone();
    await api('sms/start').send({ phone: PHONE }).expect(200);
    await api('sms/start').send({ phone: PHONE }).expect(429);
    expect(sends()).toHaveLength(1);
  });

  it('limits the texts for one number in an hour', async () => {
    await accountWithPhone();
    for (let i = 0; i < SMS_MAX_PER_PHONE; i++) {
      await api('sms/start').send({ phone: PHONE }).expect(200);
      skipCooldown(db.sms);
    }
    await api('sms/start').send({ phone: PHONE }).expect(429);
    expect(sends()).toHaveLength(SMS_MAX_PER_PHONE);
    // The same limit holds for a number without an account, so the limit tells nothing.
    for (let i = 0; i < SMS_MAX_PER_PHONE; i++) {
      db.sms.forEach((r) => (r.ip = 'elsewhere'));
      await api('sms/start').send({ phone: '+13055550199' }).expect(200);
      skipCooldown(db.sms);
    }
    db.sms.forEach((r) => (r.ip = 'elsewhere'));
    await api('sms/start').send({ phone: '+13055550199' }).expect(429);
  });

  it('limits the texts one address can ask for, over all numbers', async () => {
    for (let i = 0; i < SMS_MAX_PER_IP; i++) {
      await api('sms/start').send({ phone: `+1305555${String(1000 + i)}` }).expect(200);
    }
    await api('sms/start').send({ phone: '+13055559999' }).expect(429);
    // Requests that are an hour old no longer count.
    db.sms.forEach((r) => (r.createdAt = new Date(Date.now() - 61 * 60_000)));
    await api('sms/start').send({ phone: '+13055559999' }).expect(200);
  });

  it('refuses numbers without a country code', async () => {
    await api('sms/start').send({ phone: '3055550142' }).expect(400);
    await api('sms/start').send({ phone: '+1' }).expect(400);
    expect(db.sms).toHaveLength(0);
  });

  it('a new text closes the older one', async () => {
    await accountWithPhone();
    await api('sms/start').send({ phone: PHONE }).expect(200);
    skipCooldown(db.sms);
    await api('sms/start').send({ phone: PHONE }).expect(200);
    expect(db.sms.filter((r) => r.usedAt === null)).toHaveLength(1);
  });
});
