import { Buffer } from 'buffer';
import crypto from 'crypto';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import {
  PERSONA_API_BASE,
  PERSONA_API_VERSION,
  PERSONA_HOSTED_URL,
  PERSONA_SIGNATURE_TOLERANCE_SEC,
} from './verification.constant';

/**
 * Checks the Persona-Signature header: "t=<unix>,v1=<hex>" (several groups, space separated,
 * while a secret is being rotated). HMAC-SHA256 over "<t>.<raw body>".
 */
export function verifyPersonaSignature(
  rawBody: Buffer | string,
  header: string | undefined,
  secret: string | undefined,
  nowMs: number = Date.now(),
  toleranceSec: number = PERSONA_SIGNATURE_TOLERANCE_SEC,
): boolean {
  if (!header || !secret) return false;
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');

  for (const group of header.trim().split(/\s+/)) {
    let t: string | undefined;
    const sigs: string[] = [];
    for (const pair of group.split(',')) {
      const idx = pair.indexOf('=');
      if (idx < 0) continue;
      const key = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (key === 't') t = value;
      if (key === 'v1') sigs.push(value);
    }
    if (!t || !/^\d+$/.test(t) || sigs.length === 0) continue;
    if (Math.abs(nowMs / 1000 - Number(t)) > toleranceSec) continue;

    const expected = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest();
    for (const sig of sigs) {
      if (!/^[0-9a-f]+$/i.test(sig)) continue;
      const given = Buffer.from(sig, 'hex');
      if (given.length === expected.length && crypto.timingSafeEqual(given, expected)) return true;
    }
  }
  return false;
}

function personaHeaders() {
  const key = process.env.PERSONA_API_KEY;
  if (!key) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'ID check is not set up yet.');
  return {
    Authorization: `Bearer ${key}`,
    'Persona-Version': PERSONA_API_VERSION,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

async function personaPost(path: string, body: unknown) {
  const res = await fetch(`${PERSONA_API_BASE}${path}`, {
    method: 'POST',
    headers: personaHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new AppError(httpStatus.BAD_GATEWAY, 'Could not start the ID check. Please try again.');
  }
  return (await res.json()) as { data?: { id?: string }; meta?: Record<string, unknown> };
}

/** Creates a hosted-flow inquiry for the user. Only the inquiry id comes back to us. */
export async function createInquiry(userId: string): Promise<{ inquiryId: string }> {
  const templateId = process.env.PERSONA_TEMPLATE_ID;
  if (!templateId) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'ID check is not set up yet.');
  const json = await personaPost('/inquiries', {
    data: { attributes: { 'inquiry-template-id': templateId, 'reference-id': userId } },
  });
  const inquiryId = json.data?.id;
  if (!inquiryId) throw new AppError(httpStatus.BAD_GATEWAY, 'Could not start the ID check.');
  return { inquiryId };
}

/** Gets a fresh session token so the user can continue an inquiry they already opened. */
export async function resumeInquiry(inquiryId: string): Promise<{ sessionToken?: string }> {
  const json = await personaPost(`/inquiries/${encodeURIComponent(inquiryId)}/resume`, {});
  const token = json.meta?.['session-token'];
  return { sessionToken: typeof token === 'string' ? token : undefined };
}

export function hostedLink(inquiryId: string, sessionToken?: string): string {
  const params = new URLSearchParams({ 'inquiry-id': inquiryId });
  if (sessionToken) params.set('session-token', sessionToken);
  return `${PERSONA_HOSTED_URL}?${params.toString()}`;
}

export const PersonaClient = { createInquiry, resumeInquiry, hostedLink };
