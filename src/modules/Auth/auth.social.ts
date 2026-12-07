import httpStatus from 'http-status';
import { createRemoteJWKSet, jwtVerify, JWTVerifyGetKey } from 'jose';
import AppError from '../../errors/AppError';
import { sha256 } from './auth.utils';

export type TSocialIdentity = { sub: string; email: string | null; emailVerified: boolean };

const APPLE_ISSUER = 'https://appleid.apple.com';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

let appleKeys: JWTVerifyGetKey | null = null;
let googleKeys: JWTVerifyGetKey | null = null;

const getAppleKeys = () =>
  (appleKeys ??= createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys')));
const getGoogleKeys = () =>
  (googleKeys ??= createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')));

/** Tests swap in local key sets so no network is needed. */
export const setSocialKeySets = (keys: { apple?: JWTVerifyGetKey; google?: JWTVerifyGetKey }) => {
  if (keys.apple) appleKeys = keys.apple;
  if (keys.google) googleKeys = keys.google;
};

const list = (...values: (string | undefined)[]) =>
  values
    .flatMap((v) => (v || '').split(','))
    .map((v) => v.trim())
    .filter(Boolean);

export const appleAudiences = () => list(process.env.APPLE_CLIENT_ID);
export const googleAudiences = () =>
  list(
    process.env.GOOGLE_CLIENT_ID_IOS,
    process.env.GOOGLE_CLIENT_ID_ANDROID,
    process.env.GOOGLE_CLIENT_ID_WEB,
  );

const invalid = (provider: string) =>
  new AppError(httpStatus.UNAUTHORIZED, `Invalid ${provider} sign-in token.`);

const truthy = (v: unknown) => v === true || v === 'true';

export const verifyAppleIdToken = async (
  idToken: string,
  rawNonce?: string,
): Promise<TSocialIdentity> => {
  const audience = appleAudiences();
  if (!audience.length) {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Apple sign-in is not configured.');
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, getAppleKeys(), {
      issuer: APPLE_ISSUER,
      audience,
      algorithms: ['RS256'],
    }));
  } catch {
    throw invalid('Apple');
  }
  if (rawNonce && payload.nonce !== sha256(rawNonce) && payload.nonce !== rawNonce) {
    throw invalid('Apple');
  }
  if (!payload.sub) throw invalid('Apple');
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
  return { sub: payload.sub, email, emailVerified: !!email && truthy(payload.email_verified) };
};

export const verifyGoogleIdToken = async (idToken: string): Promise<TSocialIdentity> => {
  const audience = googleAudiences();
  if (!audience.length) {
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Google sign-in is not configured.');
  }
  let payload;
  try {
    ({ payload } = await jwtVerify(idToken, getGoogleKeys(), {
      issuer: GOOGLE_ISSUERS,
      audience,
      algorithms: ['RS256'],
    }));
  } catch {
    throw invalid('Google');
  }
  if (!payload.sub) throw invalid('Google');
  const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : null;
  return { sub: payload.sub, email, emailVerified: !!email && truthy(payload.email_verified) };
};
