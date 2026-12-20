import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';

// Daily.com REST client (ADR-0023). Property names: docs.daily.co/reference/rest-api.
// The API key is read at call time and is never logged or returned. A token is never logged.

const DAILY_API_BASE = 'https://api.daily.co/v1';
const TIMEOUT_MS = 8_000;

const apiKey = () => process.env.DAILY_API_KEY?.trim() || null;
export const isDailyConfigured = () => apiKey() !== null;

const failed = () => new AppError(httpStatus.BAD_GATEWAY, 'Could not open the call. Try again.');

type TReply = { status: number; ok: boolean; json: Record<string, unknown> };

async function send(step: string, method: 'GET' | 'POST', path: string, body?: object): Promise<TReply> {
  const key = apiKey();
  if (!key) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Calls are not set up yet.');
  try {
    const res = await fetch(`${DAILY_API_BASE}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { status: res.status, ok: res.ok, json: json ?? {} };
  } catch (err) {
    // Only the kind of error: no headers, no body.
    logger.error({ step, reason: err instanceof Error ? err.name : 'unknown' }, 'Daily did not answer');
    throw failed();
  }
}

/** The text we need from a good answer, or 502. */
function pick(step: string, r: TReply, field: 'url' | 'token'): string {
  const v = r.json[field];
  if (r.ok && typeof v === 'string' && v) return v;
  logger.error({ step, status: r.status }, 'Daily refused the request');
  throw failed();
}

export type TCallWindow = { nbf: number; exp: number; audioOnly: boolean };

/**
 * Make the private room, or take the one that is there. Create comes first, so when both people join
 * at the same moment one makes the room and the other is refused (400) and reads it.
 */
async function ensureRoom(name: string, w: TCallWindow): Promise<string> {
  const made = await send('create room', 'POST', '/rooms', {
    name,
    privacy: 'private',
    properties: {
      nbf: w.nbf,
      exp: w.exp,
      max_participants: 2,
      // Coming back after a lost connection replaces the old seat, so nobody is locked out of their own call.
      enforce_unique_user_ids: true,
      eject_at_room_exp: true,
      enable_chat: false,
      // null is "off": the only other values are kinds of recording.
      enable_recording: null,
      start_video_off: w.audioOnly,
    },
  });
  if (made.status !== httpStatus.BAD_REQUEST) return pick('create room', made, 'url');
  return pick('read room', await send('read room', 'GET', `/rooms/${encodeURIComponent(name)}`), 'url');
}

/** A pass for one room and one person. */
async function createToken(roomName: string, user: { id: string; name: string }, w: TCallWindow): Promise<string> {
  const r = await send('create token', 'POST', '/meeting-tokens', {
    properties: {
      room_name: roomName,
      user_id: user.id,
      user_name: user.name,
      nbf: w.nbf,
      exp: w.exp,
      eject_at_token_exp: true,
      is_owner: false,
      ...(w.audioOnly ? { start_video_off: true, permissions: { canSend: ['audio'] } } : {}),
    },
  });
  return pick('create token', r, 'token');
}

export const DailyClient = { ensureRoom, createToken };
