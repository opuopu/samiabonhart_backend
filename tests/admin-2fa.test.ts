/* eslint-disable @typescript-eslint/no-explicit-any */
import bcrypt from 'bcryptjs';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
  process.env.JWT_ACCESS_EXPIRES_IN = '15m';
  process.env.JWT_REFRESH_EXPIRES_IN = '30d';
  process.env.BCRYPT_SALT_ROUND = '4';
  process.env.APPLE_CLIENT_ID = 'com.makora.app';
  process.env.GOOGLE_CLIENT_ID_IOS = 'google-ios-client';
  process.env.RESEND_API_KEY = '';
});

type Row = Record<string, any>;
const h = vi.hoisted(() => ({ db: {} as Record<string, any>, sent: [] as { to: string; text: string }[] }));

vi.mock('../src/lib/email', () => ({ sendEmail: vi.fn(async (m: { to: string; text: string }) => { h.sent.push(m); }) }));

// In-memory tables with the filters these flows use. Each call works on the row at once, like one SQL statement.
vi.mock('../src/lib/prisma', () => {
  let seq = 0;
  const test = (v: any, c: any): boolean => {
    if (c === undefined) return true;
    if (c === null) return v == null;
    if (c instanceof Date) return v instanceof Date && v.getTime() === c.getTime();
    if (typeof c !== 'object') return v === c;
    return Object.entries(c).every(([op, x]: [string, any]) => {
      if (op === 'in') return x.includes(v);
      if (op === 'equals') return JSON.stringify(v) === JSON.stringify(x);
      if (op === 'lt') return v != null && v < x;
      if (op === 'lte') return v != null && v <= x;
      if (op === 'gt') return v != null && v > x;
      throw new Error(`filter ${op} is not supported here`);
    });
  };
  const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, c]) => {
    if (k === 'OR') return c.some((w: Row) => matches(row, w));
    if (k === 'user') return h.db.user.rows.some((u: Row) => u.id === row.userId && matches(u, c));
    return test(row[k], c);
  });
  const apply = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      if (v && typeof v === 'object' && 'increment' in v) row[k] += v.increment;
      else if (v && typeof v === 'object' && 'decrement' in v) row[k] -= v.decrement;
      else row[k] = v;
    }
    return { ...row };
  };
  const table = (defaults: () => Row = () => ({})) => {
    const rows: Row[] = [];
    const copy = (r?: Row) => (r ? { ...r } : null);
    return {
      rows,
      findUnique: async ({ where }: Row) => copy(rows.find((r) => matches(r, where))),
      findFirst: async ({ where }: Row = {}) => copy([...rows].reverse().find((r) => matches(r, where))),
      findMany: async ({ where }: Row = {}) => rows.filter((r) => matches(r, where)).map((r) => ({ ...r })),
      count: async ({ where }: Row = {}) => rows.filter((r) => matches(r, where)).length,
      create: async ({ data }: Row) => {
        const row = { id: `r${++seq}`, createdAt: new Date(), ...defaults(), ...data };
        rows.push(row);
        return { ...row };
      },
      update: async ({ where, data }: Row) => apply(rows.find((r) => matches(r, where))!, data),
      updateMany: async ({ where, data }: Row) => {
        const hit = rows.filter((r) => matches(r, where));
        hit.forEach((r) => apply(r, data));
        return { count: hit.length };
      },
    };
  };
  Object.assign(h.db, {
    user: table(() => ({ role: 'CLIENT', passwordHash: null, emailVerifiedAt: null, deletedAt: null, suspendedAt: null, googleSub: null, appleSub: null })),
    adminUser: table(() => ({
      totpSecretEnc: null, totpEnabledAt: null, totpLastStep: null, recoveryCodeHashes: [], twoFactorAttempts: 0, twoFactorWindowAt: null, removedAt: null,
    })),
    authCode: table(() => ({ attempts: 0, usedAt: null })),
    refreshToken: table(() => ({ revokedAt: null })),
    auditLog: table(),
    businessRule: table(),
    $queryRaw: async () => [],
    $transaction: async (fn: (tx: unknown) => unknown) => fn(h.db),
  });
  return { prisma: h.db };
});

import app from '../src/app';
import config from '../src/config';
import { AdminAccountService } from '../src/modules/Admin/adminAccounts';
import { AdminService } from '../src/modules/Admin/admin.service';
import { setSocialKeySets } from '../src/modules/Auth/auth.social';
import { base32Decode, base32Encode, decryptSecret, encryptSecret, matchTotp, totpAt, totpStep } from '../src/modules/Auth/auth.totp';

const V1 = '/api/v1';
const PASSWORD = 'a-good-password';
const OWNER = 'owner@x.test';
const post = (path: string, body: object = {}, token?: string) => {
  const r = request(app).post(V1 + path).set('x-client', 'mobile');
  return (token ? r.set('Authorization', `Bearer ${token}`) : r).send(body);
};
const get = (path: string, token: string) => request(app).get(V1 + path).set('Authorization', `Bearer ${token}`);
const call = (m: 'patch' | 'put' | 'delete', path: string, token: string, body: object = {}) =>
  request(app)[m](V1 + path).set('Authorization', `Bearer ${token}`).send(body);

const adminRow = (email: string): Row => h.db.adminUser.rows.find((a: Row) => a.email === email);
const userRow = (email: string): Row => h.db.user.rows.find((u: Row) => u.email === email);

async function addAdmin(email: string, role = 'OWNER') {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);
  await h.db.user.create({ data: { email, handle: email, role: 'ADMIN', passwordHash, emailVerifiedAt: new Date() } });
  return (await h.db.adminUser.create({ data: { email, role, passwordHash } })) as Row;
}

const login = (email: string) => post('/auth/login', { email, password: PASSWORD });
const challenge = async (email: string) => (await login(email).expect(200)).body.data.challengeToken as string;

/** Password, setup and first code. Returns the session, the secret and the recovery codes. */
async function enrol(email: string) {
  const challengeToken = await challenge(email);
  const { secret } = (await post('/auth/2fa/setup', { challengeToken }).expect(200)).body.data;
  const res = await post('/auth/2fa/enable', { challengeToken, code: totpAt(secret, totpStep()) }).expect(200);
  return { ...(res.body.data as { accessToken: string; refreshToken: string; recoveryCodes: string[] }), secret: secret as string };
}
const wrongCode = (secret: string) => {
  const near = [-2, -1, 0, 1, 2].map((d) => totpAt(secret, totpStep() + d));
  return ['000000', '111111', '222222', '333333', '444444', '555555'].find((c) => !near.includes(c)) as string;
};
/** Makes the current code usable again, as if the last login was earlier. */
const later = (email: string) => { adminRow(email).totpLastStep = totpStep() - 5; };

beforeEach(() => {
  for (const t of Object.values(h.db)) if (Array.isArray(t.rows)) t.rows.length = 0;
  h.sent.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  config.jwt_refresh_secret = 'test-refresh-secret';
});

describe('TOTP (RFC 6238, SHA1)', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  it.each([
    [59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'],
    [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130'],
  ])('at %i seconds gives %s', (seconds, code) => {
    expect(totpAt(secret, totpStep(seconds * 1000), 8)).toBe(code);
    expect(totpAt(secret, totpStep(seconds * 1000))).toBe(code.slice(2));
  });

  it('accepts one step before and after, not two, and no step used already', () => {
    const now = 1_700_000_000_000;
    const s = totpStep(now);
    for (const d of [-1, 0, 1]) expect(matchTotp(secret, totpAt(secret, s + d), null, now)).toBe(s + d);
    for (const d of [-2, 2]) expect(matchTotp(secret, totpAt(secret, s + d), null, now)).toBeNull();
    expect(matchTotp(secret, totpAt(secret, s), s, now)).toBeNull();
    expect(matchTotp(secret, totpAt(secret, s + 1), s, now)).toBe(s + 1);
  });

  it('base32 round trip, and the stored secret opens only for its own admin', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('MZXW6YTBOI').toString()).toBe('foobar');
    const stored = encryptSecret('a1', secret);
    expect(stored).not.toContain(secret);
    expect(decryptSecret('a1', stored)).toBe(secret);
    expect(decryptSecret('a2', stored)).toBeNull();
    expect(decryptSecret('a1', stored.slice(0, -2) + (stored.endsWith('AA') ? 'BB' : 'AA'))).toBeNull();
  });
});

describe('admin login', () => {
  it('the password alone gives no session; setup and a code do', async () => {
    await addAdmin(OWNER);
    const res = await login(OWNER).expect(200);
    expect(res.body.data).toEqual({ twoFactor: 'SETUP', challengeToken: expect.any(String) });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(h.db.refreshToken.rows).toHaveLength(0);

    const s = await enrol(OWNER);
    expect(s.recoveryCodes).toHaveLength(10);
    const stored = JSON.stringify(adminRow(OWNER));
    expect(stored).not.toContain(s.secret);
    for (const c of s.recoveryCodes) expect(stored).not.toContain(c);
    expect((await get('/admin/me', s.accessToken).expect(200)).body.data.role).toBe('OWNER');
    expect((await login(OWNER)).body.data.twoFactor).toBe('VERIFY');
  });

  it('the challenge token is not an access or refresh token', async () => {
    await addAdmin(OWNER);
    const token = await challenge(OWNER);
    await get('/admin/me', token).expect(401);
    await get('/auth/me', token).expect(401);
    await post('/auth/refresh-token', { refreshToken: token }).expect(401);
  });

  it('refuses a made-up challenge, one for the other step, and one from before a password change', async () => {
    await addAdmin(OWNER);
    const forged = jwt.sign({ purpose: 'admin-2fa', step: 'SETUP', adm: adminRow(OWNER).id, sub: userRow(OWNER).id }, 'test-access-secret');
    expect((await post('/auth/2fa/setup', { challengeToken: forged }).expect(401)).body.code).toBe('CHALLENGE_EXPIRED');
    const setup = await challenge(OWNER);
    const s = await enrol(OWNER);
    await post('/auth/2fa/setup', { challengeToken: setup }).expect(401); // cannot replace a working setup
    const verify = await challenge(OWNER);
    later(OWNER);
    userRow(OWNER).passwordHash = 'changed';
    await post('/auth/2fa/verify', { challengeToken: verify, code: totpAt(s.secret, totpStep()) }).expect(401);
  });

  it('enables only the newest setup secret', async () => {
    await addAdmin(OWNER);
    const challengeToken = await challenge(OWNER);
    const first = (await post('/auth/2fa/setup', { challengeToken })).body.data.secret;
    const second = (await post('/auth/2fa/setup', { challengeToken })).body.data.secret;
    await post('/auth/2fa/enable', { challengeToken, code: totpAt(first, totpStep()) }).expect(400);
    await post('/auth/2fa/enable', { challengeToken, code: totpAt(second, totpStep()) }).expect(200);
  });

  it('refuses a replayed code, also when sent twice at once', async () => {
    await addAdmin(OWNER);
    const { secret } = await enrol(OWNER);
    const challengeToken = await challenge(OWNER);
    const replay = await post('/auth/2fa/verify', { challengeToken, code: totpAt(secret, adminRow(OWNER).totpLastStep) });
    expect(replay.status).toBe(400);
    expect(replay.body.code).toBe('INVALID_CODE');
    later(OWNER);
    const code = totpAt(secret, totpStep());
    const both = await Promise.all([1, 2].map(() => post('/auth/2fa/verify', { challengeToken, code })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
  });

  it('a recovery code works once', async () => {
    await addAdmin(OWNER);
    const { recoveryCodes } = await enrol(OWNER);
    const challengeToken = await challenge(OWNER);
    const [a, b] = recoveryCodes;
    const both = await Promise.all([1, 2].map(() => post('/auth/2fa/verify', { challengeToken, code: a })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    await post('/auth/2fa/verify', { challengeToken, code: a }).expect(400);
    await post('/auth/2fa/verify', { challengeToken, code: b.toLowerCase().replace('-', ' ') }).expect(200);
    expect(adminRow(OWNER).recoveryCodeHashes).toHaveLength(8);
  });

  it('locks after 5 wrong codes, also in parallel, and opens again after 15 minutes', async () => {
    await addAdmin(OWNER);
    const { secret } = await enrol(OWNER);
    later(OWNER);
    const challengeToken = await challenge(OWNER);
    const bad = { challengeToken, code: wrongCode(secret) };
    const all = await Promise.all(Array.from({ length: 12 }, () => post('/auth/2fa/verify', bad)));
    expect(all.filter((r) => r.status === 400)).toHaveLength(5);
    expect(all.filter((r) => r.status === 429)).toHaveLength(7);
    const good = { challengeToken, code: totpAt(secret, totpStep()) };
    expect((await post('/auth/2fa/verify', good).expect(429)).body.code).toBe('TOO_MANY_ATTEMPTS');
    adminRow(OWNER).twoFactorWindowAt = new Date(Date.now() - 16 * 60_000);
    await post('/auth/2fa/verify', good).expect(200);
  });

  it('a correct login does not clear earlier wrong codes', async () => {
    await addAdmin(OWNER);
    const { secret } = await enrol(OWNER);
    const challengeToken = await challenge(OWNER);
    const bad = { challengeToken, code: wrongCode(secret) };
    for (let i = 0; i < 4; i++) await post('/auth/2fa/verify', bad).expect(400);
    later(OWNER);
    await post('/auth/2fa/verify', { challengeToken, code: totpAt(secret, totpStep()) }).expect(200);
    await post('/auth/2fa/verify', bad).expect(400);
    await post('/auth/2fa/verify', bad).expect(429);
  });

  it('a changed server secret means setting up again', async () => {
    await addAdmin(OWNER);
    const old = await enrol(OWNER);
    config.jwt_refresh_secret = 'another-secret';
    expect((await login(OWNER)).body.data.twoFactor).toBe('SETUP');
    const s = await enrol(OWNER);
    await get('/admin/me', s.accessToken).expect(200);
    await get('/admin/me', old.accessToken).expect(401);
  });

  it('a normal user still logs in with the password only', async () => {
    await h.db.user.create({ data: { email: 'c@x.test', handle: 'cee', passwordHash: await bcrypt.hash(PASSWORD, 4), emailVerifiedAt: new Date() } });
    expect((await login('c@x.test').expect(200)).body.data.accessToken).toBeTruthy();
  });
});

describe('other ways to a session are refused for admins', () => {
  let google: (claims: object) => Promise<string>;
  let apple: typeof google;
  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' }] });
    setSocialKeySets({ apple: keys, google: keys });
    const signer = (iss: string, aud: string) => (claims: object) =>
      new SignJWT({ ...claims }).setProtectedHeader({ alg: 'RS256', kid: 'k' }).setIssuer(iss).setAudience(aud).setIssuedAt().setExpirationTime('5m').sign(privateKey);
    google = signer('https://accounts.google.com', 'google-ios-client');
    apple = signer('https://appleid.apple.com', 'com.makora.app');
  });

  it.each(['google', 'apple'])('%s sign-in, by email and when linked before', async (provider) => {
    await addAdmin(OWNER);
    const idToken = await (provider === 'google' ? google : apple)({ sub: 's1', email: OWNER, email_verified: true });
    expect((await post(`/auth/${provider}`, { idToken }).expect(403)).body.code).toBe('ADMIN_LOGIN_ONLY');
    expect(userRow(OWNER)[`${provider}Sub`]).toBeNull(); // nothing was linked
    userRow(OWNER)[`${provider}Sub`] = 's1';
    await post(`/auth/${provider}`, { idToken }).expect(403);
    expect(h.db.refreshToken.rows).toHaveLength(0);
  });

  it('sign-up and the email code', async () => {
    await addAdmin(OWNER);
    userRow(OWNER).emailVerifiedAt = null;
    await post('/auth/signup', { email: OWNER, password: 'another-password' }).expect(409);
    await post('/auth/resend-code', { email: OWNER }).expect(200);
    const code = /(\d{6})/.exec(h.sent[0].text)![1];
    await post('/auth/verify-email', { email: OWNER, code }).expect(403);
    expect(h.db.refreshToken.rows).toHaveLength(0);
  });

  it('sessions from before someone became an admin', async () => {
    await addAdmin(OWNER);
    await h.db.user.create({ data: { email: 'c@x.test', handle: 'cee', passwordHash: await bcrypt.hash(PASSWORD, 4), emailVerifiedAt: new Date() } });
    const before = (await login('c@x.test').expect(200)).body.data;
    const row = await AdminAccountService.create(adminRow(OWNER).id, { email: 'c@x.test', password: PASSWORD, role: 'ADMIN' });
    await post('/auth/refresh-token', { refreshToken: before.refreshToken }).expect(401);
    await enrol('c@x.test');
    await get('/admin/me', before.accessToken).expect(401); // also once two-step login is on
    expect(row.role).toBe('ADMIN');
  });

  it('an admin session refreshes, until two-step login is reset', async () => {
    await addAdmin(OWNER);
    await addAdmin('b@x.test', 'ADMIN');
    const owner = await enrol(OWNER);
    const b = await enrol('b@x.test');
    const next = (await post('/auth/refresh-token', { refreshToken: b.refreshToken }).expect(200)).body.data;
    await get('/admin/me', next.accessToken).expect(200);

    await post(`/admin/admins/${adminRow('b@x.test').id}/reset-2fa`, {}, owner.accessToken).expect(200);
    await get('/admin/me', next.accessToken).expect(401);
    for (const t of h.db.refreshToken.rows) t.revokedAt = null; // even if a token was missed
    await post('/auth/refresh-token', { refreshToken: next.refreshToken }).expect(401);
    const again = await enrol('b@x.test');
    await get('/admin/me', next.accessToken).expect(401); // the old token stays dead after the new setup
    await get('/admin/me', again.accessToken).expect(200);
  });

  it('a disabled or removed admin gets nothing', async () => {
    await addAdmin(OWNER);
    const owner = await enrol(OWNER);
    for (const [email, off] of [
      ['d@x.test', (id: string) => call('patch', `/admin/admins/${id}`, owner.accessToken, { active: false })],
      ['r@x.test', (id: string) => call('delete', `/admin/admins/${id}`, owner.accessToken)],
    ] as const) {
      await addAdmin(email, 'ADMIN');
      const s = await enrol(email);
      later(email);
      const open = await challenge(email);
      await off(adminRow(email).id).expect(200);
      await login(email).expect(401);
      await post('/auth/2fa/verify', { challengeToken: open, code: totpAt(s.secret, totpStep()) }).expect(401);
      await post('/auth/refresh-token', { refreshToken: s.refreshToken }).expect(401);
      await get('/admin/me', s.accessToken).expect(401);
    }
    const removed = adminRow('r@x.test');
    expect(removed.removedAt).toBeInstanceOf(Date);
    userRow('r@x.test').deletedAt = null; // even if the user row came back
    await login('r@x.test').expect(401);
    await post('/admin/admins', { email: 'r@x.test', password: PASSWORD, role: 'ADMIN' }, owner.accessToken).expect(409);
    const list = (await get('/admin/admins', owner.accessToken).expect(200)).body.data;
    expect(list[0].twoFactorEnabled).toBe(true);
    expect(list.map((a: Row) => a.email)).toEqual([OWNER, 'd@x.test']);
    expect(JSON.stringify(list)).not.toMatch(/totpSecret|Hash/);
  });
});

describe('roles', () => {
  it('the last active owner cannot be demoted, disabled or removed', async () => {
    const a = await addAdmin(OWNER);
    const b = await addAdmin('b@x.test', 'ADMIN');
    for (const run of [
      () => AdminAccountService.update(b.id, a.id, { role: 'ADMIN' }),
      () => AdminAccountService.update(b.id, a.id, { active: false }),
      () => AdminAccountService.remove(b.id, a.id),
    ]) {
      await expect(run()).rejects.toMatchObject({ code: 'LAST_OWNER' });
    }
    // A disabled owner does not count.
    const c = await addAdmin('c@x.test');
    userRow('c@x.test').deletedAt = new Date();
    await expect(AdminAccountService.remove(b.id, a.id)).rejects.toMatchObject({ code: 'LAST_OWNER' });
    userRow('c@x.test').deletedAt = null;
    await AdminAccountService.update(c.id, a.id, { role: 'ADMIN' });
    expect(adminRow(OWNER).role).toBe('ADMIN');
  });

  it('only an owner manages admins', async () => {
    const target = await addAdmin(OWNER);
    for (const role of ['ADMIN', 'SUPPORT', 'DEVELOPER']) {
      const email = `${role.toLowerCase()}@x.test`;
      await addAdmin(email, role);
      const { accessToken } = await enrol(email);
      await get('/admin/admins', accessToken).expect(403);
      await post(`/admin/admins/${target.id}/reset-2fa`, {}, accessToken).expect(403);
      await call('delete', `/admin/admins/${target.id}`, accessToken).expect(403);
    }
  });

  it('nobody strikes a staff account', async () => {
    await addAdmin(OWNER);
    await addAdmin('b@x.test', 'ADMIN');
    const strike = vi.spyOn(AdminService, 'addStrike').mockResolvedValue({} as never);
    const { accessToken } = await enrol('b@x.test');
    await post(`/admin/users/${userRow(OWNER).id}/strikes`, { reason: 'x', level: 'REMOVAL' }, accessToken).expect(400);
    expect(strike).not.toHaveBeenCalled();
  });

  it('DEVELOPER reads what SUPPORT reads plus audit log and rules, and writes nothing', async () => {
    await addAdmin('dev@x.test', 'DEVELOPER');
    const { accessToken } = await enrol('dev@x.test');
    const empty = { rows: [], total: 0 } as never;
    vi.spyOn(AdminService, 'listUsers').mockResolvedValue(empty);
    vi.spyOn(AdminService, 'listAudit').mockResolvedValue(empty);
    vi.spyOn(AdminService, 'listRules').mockResolvedValue([] as never);
    for (const p of ['/admin/me', '/admin/users', '/admin/audit-log', '/admin/business-rules']) await get(p, accessToken).expect(200);
    for (const p of ['/admin/payouts', '/admin/promo-codes', '/admin/admins', '/admin/cms/ideas', '/admin/ai/logs']) await get(p, accessToken).expect(403);

    // Writes SUPPORT may do, some of them inside sub-routers without a check of their own.
    const reply = await post('/admin/tickets/t1/reply', { body: 'hi' }, accessToken).expect(403);
    expect(reply.body.message).toBe('Developer accounts can only read.');
    await post('/admin/ai/tickets/t1/draft', {}, accessToken).expect(403);
    await call('patch', '/admin/tickets/t1', accessToken, { status: 'CLOSED' }).expect(403);
    await call('patch', '/admin/reports/r1', accessToken, { status: 'DISMISSED' }).expect(403);
    await call('put', '/admin/business-rules/K', accessToken, { value: 1 }).expect(403);
    await call('delete', '/admin/promo-codes/p1', accessToken).expect(403);
    await post('/admin/moderation/m1/approve', {}, accessToken).expect(403);
    await post('/admin/creator-codes', { kind: 'AGENCY' }, accessToken).expect(403);
  });

  it('OWNER passes the ADMIN checks', async () => {
    await addAdmin(OWNER);
    const { accessToken } = await enrol(OWNER);
    vi.spyOn(AdminService, 'listPayouts').mockResolvedValue({ rows: [], total: 0 } as never);
    vi.spyOn(AdminService, 'setRule').mockResolvedValue({} as never);
    await get('/admin/payouts', accessToken).expect(200);
    await call('put', '/admin/business-rules/ANY_KEY', accessToken, { value: 1 }).expect(200);
  });
});
