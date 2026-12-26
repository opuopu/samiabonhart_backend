/* eslint-disable no-unused-vars, @typescript-eslint/no-explicit-any */
import cookieParser from 'cookie-parser';
import express from 'express';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendEmail } from '../../lib/email';

vi.hoisted(() => {
  process.env.JWT_ACCESS_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
  process.env.JWT_ACCESS_EXPIRES_IN = '15m';
  process.env.JWT_REFRESH_EXPIRES_IN = '30d';
  process.env.BCRYPT_SALT_ROUND = '4';
  process.env.APPLE_CLIENT_ID = 'com.makora.app';
  process.env.GOOGLE_CLIENT_ID_IOS = 'google-ios-client';
  process.env.GOOGLE_CLIENT_ID_ANDROID = '';
  process.env.GOOGLE_CLIENT_ID_WEB = '';
  process.env.RESEND_API_KEY = '';
});

// ---- In-memory fake of the Prisma client parts auth uses ----
type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  users: [] as Row[],
  codes: [] as Row[],
  tokens: [] as Row[],
  sent: [] as { to: string; text: string }[],
}));

vi.mock('../../lib/email', () => ({
  sendEmail: vi.fn(async (m: { to: string; text: string }) => {
    db.sent.push(m);
  }),
}));

vi.mock('../../lib/prisma', () => {
  let seq = 0;
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v && typeof v === 'object' && !(v instanceof Date) && 'in' in v) return v.in.includes(row[k]);
      return (row[k] ?? null) === v;
    });
  const apply = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      if (v && typeof v === 'object' && 'increment' in v) row[k] = (row[k] ?? 0) + v.increment;
      else if (v !== undefined) row[k] = v;
    }
    return row;
  };
  const unique = (rows: Row[], where: Row) => {
    if (Object.keys(where).length !== 1 || Object.values(where)[0] == null) {
      throw new Error('findUnique needs one unique field');
    }
    return rows.find((r) => matches(r, where)) ?? null;
  };
  const prisma = {
    user: {
      findUnique: async ({ where }: Row) => unique(db.users, where),
      findMany: async ({ where }: Row) => db.users.filter((u) => matches(u, where)),
      create: async ({ data }: Row) => {
        if (db.users.some((u) => u.email === data.email || u.handle === data.handle)) {
          throw new Error('unique violation');
        }
        const row = {
          id: `u${++seq}`, passwordHash: null, appleSub: null, googleSub: null, emailVerifiedAt: null,
          birthday: null, displayName: null, avatarUrl: null, role: 'CLIENT', acceptedTermsAt: null,
          termsVersion: null, deletedAt: null, ...data,
        };
        db.users.push(row);
        return row;
      },
      update: async ({ where, data }: Row) => apply(unique(db.users, where)!, data),
    },
    authCode: {
      create: async ({ data }: Row) => {
        const row = { id: `c${++seq}`, attempts: 0, usedAt: null, createdAt: new Date(), ...data };
        db.codes.push(row);
        return row;
      },
      findFirst: async ({ where }: Row) =>
        db.codes.filter((c) => matches(c, where)).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null,
      update: async ({ where, data }: Row) => apply(unique(db.codes, where)!, data),
      updateMany: async ({ where, data }: Row) => {
        const rows = db.codes.filter((c) => matches(c, where));
        rows.forEach((r) => apply(r, data));
        return { count: rows.length };
      },
    },
    // Reset links are covered in auth.resetSms.test.ts; here they only need to exist.
    passwordResetToken: {
      create: async ({ data }: Row) => data,
      updateMany: async () => ({ count: 0 }),
    },
    refreshToken: {
      create: async ({ data }: Row) => {
        const row = { revokedAt: null, createdAt: new Date(), ...data };
        db.tokens.push(row);
        return row;
      },
      findUnique: async ({ where }: Row) => unique(db.tokens, where),
      findFirst: async ({ where }: Row) => db.tokens.find((t) => matches(t, where)) ?? null,
      updateMany: async ({ where, data }: Row) => {
        const rows = db.tokens.filter((t) => matches(t, where));
        rows.forEach((r) => apply(r, data));
        return { count: rows.length };
      },
    },
  };
  return { prisma };
});

import globalErrorHandler from '../../middlewares/globalErrorhandler';
import { AuthRoutes } from './auth.route';
import { setSocialKeySets } from './auth.social';
import { ageOn, checkHandleRules, isAdult, normalizeHandle } from './auth.utils';
import { CODE_MAX_ATTEMPTS } from './auth.constant';

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/v1/auth', AuthRoutes);
app.use(globalErrorHandler);

const lastCode = (email: string) => {
  const mail = [...db.sent].reverse().find((m) => m.to === email);
  // The reset email also carries a link, so the code is read from its own sentence.
  return /code\D*(\d{6})\b/i.exec(mail?.text ?? '')?.[1] as string;
};

const signUpAndVerify = async (email = 'ana@example.com', password = 'secret123') => {
  await request(app).post('/api/v1/auth/signup').send({ email, password }).expect(201);
  const res = await request(app)
    .post('/api/v1/auth/verify-email')
    .set('x-client', 'mobile')
    .send({ email, code: lastCode(email) })
    .expect(200);
  return res.body.data as { accessToken: string; refreshToken: string };
};

beforeEach(() => {
  db.users.length = 0;
  db.codes.length = 0;
  db.tokens.length = 0;
  db.sent.length = 0;
});

describe('email codes', () => {
  it('sends a hashed 6-digit code and verifies it once', async () => {
    await request(app).post('/api/v1/auth/signup').send({ email: 'A@Example.com', password: 'secret123' }).expect(201);
    const code = lastCode('a@example.com');
    expect(code).toMatch(/^\d{6}$/);
    expect(db.codes[0].codeHash).not.toContain(code);
    await request(app).post('/api/v1/auth/verify-email').send({ email: 'a@example.com', code }).expect(200);
    await request(app).post('/api/v1/auth/verify-email').send({ email: 'a@example.com', code }).expect(400);
  });

  it('rejects an expired code', async () => {
    await request(app).post('/api/v1/auth/signup').send({ email: 'b@example.com', password: 'secret123' });
    db.codes[0].expiresAt = new Date(Date.now() - 1000);
    const res = await request(app)
      .post('/api/v1/auth/verify-email')
      .send({ email: 'b@example.com', code: lastCode('b@example.com') });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/expired/i);
  });

  it('locks the code after too many wrong attempts', async () => {
    await request(app).post('/api/v1/auth/signup').send({ email: 'c@example.com', password: 'secret123' });
    const good = lastCode('c@example.com');
    const bad = good === '000000' ? '111111' : '000000';
    for (let i = 0; i < CODE_MAX_ATTEMPTS; i++) {
      await request(app).post('/api/v1/auth/verify-email').send({ email: 'c@example.com', code: bad }).expect(400);
    }
    await request(app).post('/api/v1/auth/verify-email').send({ email: 'c@example.com', code: good }).expect(429);
  });

  it('keeps the sign up when the code email fails, and lets Resend send it at once', async () => {
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('Email send failed'));
    const res = await request(app)
      .post('/api/v1/auth/signup')
      .send({ email: 'z@example.com', password: 'secret123' })
      .expect(201);
    expect(res.body.data.emailSent).toBe(false);
    await request(app).post('/api/v1/auth/resend-code').send({ email: 'z@example.com' }).expect(200);
    expect(db.sent[db.sent.length - 1]?.to).toBe('z@example.com');
  });

  it('blocks a resend inside the cooldown', async () => {
    await request(app).post('/api/v1/auth/signup').send({ email: 'd@example.com', password: 'secret123' });
    await request(app).post('/api/v1/auth/resend-code').send({ email: 'd@example.com' }).expect(429);
  });

  it('resets the password by code and logs out every device', async () => {
    const { refreshToken } = await signUpAndVerify('e@example.com');
    await request(app).post('/api/v1/auth/forgot-password').send({ email: 'e@example.com' }).expect(200);
    await request(app).post('/api/v1/auth/forgot-password').send({ email: 'nobody@example.com' }).expect(200);
    await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ email: 'e@example.com', code: lastCode('e@example.com'), password: 'newsecret1' })
      .expect(200);
    await request(app).post('/api/v1/auth/login').send({ email: 'e@example.com', password: 'secret123' }).expect(401);
    await request(app).post('/api/v1/auth/login').send({ email: 'e@example.com', password: 'newsecret1' }).expect(200);
    await request(app).post('/api/v1/auth/refresh-token').send({ refreshToken }).expect(401);
  });

  it('refuses login before the email is verified', async () => {
    await request(app).post('/api/v1/auth/signup').send({ email: 'f@example.com', password: 'secret123' });
    await request(app).post('/api/v1/auth/login').send({ email: 'f@example.com', password: 'secret123' }).expect(403);
  });
});

describe('sessions', () => {
  it('sets an httpOnly refresh cookie on login; body token only for mobile', async () => {
    await signUpAndVerify('g@example.com');
    const web = await request(app).post('/api/v1/auth/login').send({ email: 'g@example.com', password: 'secret123' });
    expect(web.status).toBe(200);
    const cookie = String(web.headers['set-cookie']);
    expect(cookie).toMatch(/refreshToken=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(web.body.data.refreshToken).toBeUndefined();
    expect(web.body.data.accessToken).toBeTruthy();

    const mobile = await request(app)
      .post('/api/v1/auth/login')
      .set('x-client', 'mobile')
      .send({ email: 'g@example.com', password: 'secret123' });
    expect(mobile.body.data.refreshToken).toBeTruthy();
  });

  it('rotates refresh tokens and kills the chain when an old one is reused', async () => {
    const first = await signUpAndVerify('h@example.com');
    const r1 = await request(app)
      .post('/api/v1/auth/refresh-token')
      .set('x-client', 'mobile')
      .send({ refreshToken: first.refreshToken })
      .expect(200);
    const second = r1.body.data.refreshToken as string;
    expect(second).not.toBe(first.refreshToken);

    // Reuse of the old token fails and revokes the new one too.
    for (const t of db.tokens) if (t.revokedAt) t.revokedAt = new Date(Date.now() - 31_000);
    await request(app).post('/api/v1/auth/refresh-token').send({ refreshToken: first.refreshToken }).expect(401);
    await request(app).post('/api/v1/auth/refresh-token').send({ refreshToken: second }).expect(401);
  });

  it('accepts a token replaced moments ago, when the answer with the new one was lost', async () => {
    const first = await signUpAndVerify('lost@example.com');
    const send = (refreshToken: string) =>
      request(app).post('/api/v1/auth/refresh-token').set('X-Client', 'mobile').send({ refreshToken });
    const lost = (await send(first.refreshToken).expect(200)).body.data.refreshToken as string;
    const again = (await send(first.refreshToken).expect(200)).body.data.refreshToken as string;
    await send(again).expect(200);
    await send(lost).expect(200);
  });

  it('keeps the session when two requests send the same token at once', async () => {
    const { refreshToken } = await signUpAndVerify('race@example.com');
    const send = () => request(app).post('/api/v1/auth/refresh-token').send({ refreshToken });
    const both = await Promise.all([send(), send()]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
  });

  it('refuses a replaced token right after logout', async () => {
    const first = await signUpAndVerify('out@example.com');
    const send = (path: string, refreshToken: string) =>
      request(app).post(`/api/v1/auth/${path}`).set('X-Client', 'mobile').send({ refreshToken });
    const second = (await send('refresh-token', first.refreshToken).expect(200)).body.data.refreshToken as string;
    await send('logout', second).expect(200);
    await send('refresh-token', first.refreshToken).expect(401);
    await send('refresh-token', second).expect(401);
  });

  it('refreshes from the cookie and logout revokes it', async () => {
    await signUpAndVerify('i@example.com');
    const login = await request(app).post('/api/v1/auth/login').send({ email: 'i@example.com', password: 'secret123' });
    const cookie = login.headers['set-cookie'] as unknown as string[];
    const refreshed = await request(app).post('/api/v1/auth/refresh-token').set('Cookie', cookie).expect(200);
    const newCookie = refreshed.headers['set-cookie'] as unknown as string[];
    await request(app).post('/api/v1/auth/logout').set('Cookie', newCookie).expect(200);
    await request(app).post('/api/v1/auth/refresh-token').set('Cookie', newCookie).expect(401);
  });

  it('rejects a garbage refresh token', async () => {
    await request(app).post('/api/v1/auth/refresh-token').send({ refreshToken: 'nope' }).expect(401);
  });
});

describe('Apple and Google sign-in', () => {
  let signApple: (claims: Record<string, unknown>, opts?: { iss?: string; aud?: string; exp?: string }) => Promise<string>;
  let signGoogle: typeof signApple;
  let signWithStranger: typeof signApple;

  beforeAll(async () => {
    const make = async (kid: string) => {
      const { publicKey, privateKey } = await generateKeyPair('RS256');
      const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256' };
      return { privateKey, jwk };
    };
    const apple = await make('apple-1');
    const google = await make('google-1');
    const stranger = await make('apple-1'); // same kid, different key
    setSocialKeySets({
      apple: createLocalJWKSet({ keys: [apple.jwk] }),
      google: createLocalJWKSet({ keys: [google.jwk] }),
    });
    const signer = (key: CryptoKey, kid: string, iss: string, aud: string) =>
      (claims: Record<string, unknown>, opts: { iss?: string; aud?: string; exp?: string } = {}) =>
        new SignJWT(claims)
          .setProtectedHeader({ alg: 'RS256', kid })
          .setIssuer(opts.iss ?? iss)
          .setAudience(opts.aud ?? aud)
          .setIssuedAt()
          .setExpirationTime(opts.exp ?? '5m')
          .sign(key);
    signApple = signer(apple.privateKey, 'apple-1', 'https://appleid.apple.com', 'com.makora.app');
    signGoogle = signer(google.privateKey, 'google-1', 'https://accounts.google.com', 'google-ios-client');
    signWithStranger = signer(stranger.privateKey, 'apple-1', 'https://appleid.apple.com', 'com.makora.app');
  });

  const claims = { sub: 'apple-user-1', email: 'j@example.com', email_verified: 'true' };

  it('accepts a valid Apple token and creates the user', async () => {
    const res = await request(app).post('/api/v1/auth/apple').send({ idToken: await signApple(claims) }).expect(200);
    expect(res.body.data.isNew).toBe(true);
    expect(res.body.data.user.onboarding.needsHandle).toBe(true);
    expect(db.users[0].appleSub).toBe('apple-user-1');
  });

  it('rejects Apple tokens with wrong audience, issuer, expiry or key', async () => {
    const bad = [
      await signApple(claims, { aud: 'com.someone.else' }),
      await signApple(claims, { iss: 'https://evil.example.com' }),
      await signApple(claims, { exp: '-1m' }),
      await signWithStranger(claims),
      'not-a-jwt',
    ];
    for (const idToken of bad) {
      await request(app).post('/api/v1/auth/apple').send({ idToken }).expect(401);
    }
    expect(db.users).toHaveLength(0);
  });

  it('checks the Apple nonce when given', async () => {
    const idToken = await signApple({ ...claims, nonce: 'other' });
    await request(app).post('/api/v1/auth/apple').send({ idToken, nonce: 'raw-nonce' }).expect(401);
  });

  it('rejects a Google token signed for another app and links a valid one by email', async () => {
    const gClaims = { sub: 'g-1', email: 'k@example.com', email_verified: true };
    await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: await signGoogle(gClaims, { aud: 'other-client' }) })
      .expect(401);
    await request(app)
      .post('/api/v1/auth/google')
      .send({ idToken: await signApple(gClaims) }) // Apple key and issuer
      .expect(401);

    await signUpAndVerify('k@example.com');
    const res = await request(app).post('/api/v1/auth/google').send({ idToken: await signGoogle(gClaims) }).expect(200);
    expect(res.body.data.isNew).toBe(false);
    expect(db.users.find((u) => u.email === 'k@example.com')?.googleSub).toBe('g-1');
  });

  it('refuses a new Google user without a verified email', async () => {
    const idToken = await signGoogle({ sub: 'g-2', email: 'l@example.com', email_verified: false });
    await request(app).post('/api/v1/auth/google').send({ idToken }).expect(400);
  });
});

describe('18+ check', () => {
  it('computes age by calendar date', () => {
    const now = new Date(Date.UTC(2026, 5, 15));
    expect(ageOn(new Date(Date.UTC(2008, 5, 15)), now)).toBe(18);
    expect(isAdult(new Date(Date.UTC(2008, 5, 15)), now)).toBe(true);
    expect(isAdult(new Date(Date.UTC(2008, 5, 16)), now)).toBe(false);
    expect(isAdult(new Date(Date.UTC(2000, 1, 29)), now)).toBe(true);
  });

  it('blocks under-18 birthdays and saves adult ones', async () => {
    const { accessToken } = await signUpAndVerify('m@example.com');
    const now = new Date();
    const teen = `${now.getUTCFullYear() - 17}-01-01`;
    const auth = { Authorization: `Bearer ${accessToken}` };
    await request(app).patch('/api/v1/auth/me/birthday').set(auth).send({ birthday: teen }).expect(403);
    await request(app).patch('/api/v1/auth/me/birthday').set(auth).send({ birthday: '2001-02-30' }).expect(400);
    const ok = await request(app).patch('/api/v1/auth/me/birthday').set(auth).send({ birthday: '1995-04-10' }).expect(200);
    expect(ok.body.data.onboarding.needsBirthday).toBe(false);
    await request(app).patch('/api/v1/auth/me/birthday').set(auth).send({ birthday: '1990-01-01' }).expect(409);
  });

  it('stores terms version and time, and role choice', async () => {
    const { accessToken } = await signUpAndVerify('n@example.com');
    const auth = { Authorization: `Bearer ${accessToken}` };
    await request(app).post('/api/v1/auth/me/accept-terms').set(auth).send({ termsVersion: '2026-01' }).expect(200);
    expect(db.users[0].termsVersion).toBe('2026-01');
    expect(db.users[0].acceptedTermsAt).toBeInstanceOf(Date);
    db.users[0].creatorAccessAt = new Date(); // ADR-0012: creator roles need access first
    await request(app).patch('/api/v1/auth/me/role').set(auth).send({ role: 'BOTH' }).expect(200);
    await request(app).patch('/api/v1/auth/me/role').set(auth).send({ role: 'ADMIN' }).expect(400);
    await request(app).get('/api/v1/auth/me').expect(401);
  });
});

describe('handle rules', () => {
  it('applies R1', () => {
    expect(normalizeHandle('  @Ana.Lee ')).toBe('ana.lee');
    expect(checkHandleRules('ana.lee').ok).toBe(true);
    expect(checkHandleRules('an').ok).toBe(false);
    expect(checkHandleRules('a'.repeat(21)).ok).toBe(false);
    expect(checkHandleRules('.ana').ok).toBe(false);
    expect(checkHandleRules('ana.').ok).toBe(false);
    expect(checkHandleRules('an..a').ok).toBe(false);
    expect(checkHandleRules('ana-lee').ok).toBe(false);
    expect(checkHandleRules('admin').ok).toBe(false);
    expect(checkHandleRules('makora_team').ok).toBe(false);
    expect(checkHandleRules('new_abc').ok).toBe(false);
  });

  it('checks availability, suggests, and saves lowercase', async () => {
    const a = await signUpAndVerify('o@example.com');
    const b = await signUpAndVerify('p@example.com');
    await request(app)
      .patch('/api/v1/auth/me/handle')
      .set('Authorization', `Bearer ${a.accessToken}`)
      .send({ handle: '@Sunny.Shots' })
      .expect(200);
    expect(db.users[0].handle).toBe('sunny.shots');

    const taken = await request(app).get('/api/v1/auth/handle-available?handle=SUNNY.shots').expect(200);
    expect(taken.body.data.available).toBe(false);
    expect(taken.body.data.suggestions.length).toBeGreaterThan(0);

    const own = await request(app)
      .get('/api/v1/auth/handle-available?handle=sunny.shots')
      .set('Authorization', `Bearer ${a.accessToken}`);
    expect(own.body.data.available).toBe(true);

    await request(app)
      .patch('/api/v1/auth/me/handle')
      .set('Authorization', `Bearer ${b.accessToken}`)
      .send({ handle: 'sunny.shots' })
      .expect(409);
    await request(app)
      .patch('/api/v1/auth/me/handle')
      .set('Authorization', `Bearer ${b.accessToken}`)
      .send({ handle: 'support' })
      .expect(400);
  });
});
