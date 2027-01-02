import AppError from '../../errors/AppError';
import { aiAvailable, runAi } from '../../lib/ai/ai.service';
import { AiImage, aiModels } from '../../lib/ai/provider';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { ruleBool } from '../../lib/ruleNumber';
import { readStoredObject } from '../Upload/upload.service';
import { keyFromUrl, MediaKind } from './moderation.service';

// AI screening (ADR-0018). Runs after the request has answered, only flags items for an admin to
// review (source AI, aiStatus OPEN), and never hides, deletes or bans. Failures are only logged.

export const AI_CATEGORIES = ['NUDITY', 'VIOLENCE', 'HATE', 'CONTACT_INFO', 'SCAM', 'SPAM', 'OTHER'] as const;
export const AI_SEVERITIES = ['HIGH', 'MEDIUM', 'LOW'] as const;
type Category = (typeof AI_CATEGORIES)[number];
type Severity = (typeof AI_SEVERITIES)[number];
export type ScreenVerdict = { flag: boolean; category: Category; severity: Severity; reason: string };

export const SCREEN_MAX_BYTES = 5 * 1024 * 1024;
const SCREENED_KINDS: MediaKind[] = ['avatar', 'portfolio', 'chat'];

const IMAGE_TYPES: Record<string, AiImage['mediaType']> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
};
const mediaTypeOf = (key: string): AiImage['mediaType'] | null => IMAGE_TYPES[key.split('.').pop()?.toLowerCase() ?? ''] ?? null;

const SCREEN_SCHEMA = {
  type: 'object',
  properties: {
    flag: { type: 'boolean' },
    category: { type: 'string', enum: [...AI_CATEGORIES] },
    severity: { type: 'string', enum: [...AI_SEVERITIES] },
    reason: { type: 'string' },
  },
  required: ['flag', 'category', 'severity', 'reason'],
  additionalProperties: false,
};

const RULES = `You screen content on Makora, a marketplace where clients book local content creators (photos, reels, lessons).
You only flag things for a person on the Makora team to review; you never decide anything.
Flag only clear problems: NUDITY (sexual or nude content), VIOLENCE (gore, weapons used to threaten), HATE (slurs, hate symbols, harassment), CONTACT_INFO (phone, email, social handles or links shared to move off the app; tags like [phone], [email], [handle], [link] mean such details were there), SCAM (payment outside the app, fake offers, phishing), SPAM (repeated ads, unrelated promotion), OTHER (anything else clearly unsafe).
Normal portraits, fashion, fitness, food, travel and friendly chat about a booking are fine: flag=false.
When flag is false use category OTHER and severity LOW. "reason": one short sentence, no personal details.`;

function parse(json: unknown): ScreenVerdict | null {
  if (!json || typeof json !== 'object') return null;
  const j = json as Record<string, unknown>;
  if (typeof j.flag !== 'boolean') return null;
  const category = AI_CATEGORIES.includes(j.category as Category) ? (j.category as Category) : 'OTHER';
  const severity = AI_SEVERITIES.includes(j.severity as Severity) ? (j.severity as Severity) : 'LOW';
  return { flag: j.flag, category, severity, reason: typeof j.reason === 'string' ? j.reason.slice(0, 300) : '' };
}

const aiFields = (v: ScreenVerdict) => ({
  source: 'AI' as const,
  aiCategory: v.category,
  aiSeverity: v.severity,
  aiReason: v.reason,
  aiStatus: 'OPEN' as const,
  aiCheckedAt: new Date(),
});

async function enabled(rule: 'AI_SCREEN_PHOTOS' | 'AI_SCREEN_MESSAGES'): Promise<boolean> {
  return (await ruleBool(rule)) && (await aiAvailable());
}

/** Screen one uploaded photo. Returns the verdict, or null when skipped. */
export async function screenPhoto(ownerId: string, url: string, kind: MediaKind): Promise<ScreenVerdict | null> {
  if (!SCREENED_KINDS.includes(kind)) return null;
  const storageKey = keyFromUrl(url);
  const mediaType = storageKey ? mediaTypeOf(storageKey) : null;
  if (!storageKey || !mediaType) return null;
  if (!(await enabled('AI_SCREEN_PHOTOS'))) return null;
  const file = await readStoredObject(storageKey, SCREEN_MAX_BYTES);
  if (!file) return null;

  const ai = await runAi({
    kind: 'screen_photo', model: aiModels().fast, system: `${RULES}\nTask: check this ${kind} photo.`, effort: 'low',
    jsonSchema: SCREEN_SCHEMA, maxTokens: 200, userId: ownerId,
    messages: [{ role: 'user', content: `A ${kind} photo uploaded by a user.`, images: [{ mediaType, base64: file.bytes.toString('base64') }] }],
  });
  const v = ai.ok ? parse(ai.json) : null;
  if (!v?.flag) return v;
  await prisma.moderationItem.upsert({
    where: { storageKey },
    create: { ownerId, storageKey, kind, ...aiFields(v) },
    update: aiFields(v),
  });
  return v;
}

/** Screen one saved chat message. Returns the verdict, or null when skipped. */
export async function screenMessage(messageId: string): Promise<ScreenVerdict | null> {
  if (!(await enabled('AI_SCREEN_MESSAGES'))) return null;
  const m = await prisma.message.findUnique({ where: { id: messageId }, select: { id: true, senderId: true, body: true, system: true } });
  if (!m || m.system || !m.senderId || !m.body.trim()) return null;

  const ai = await runAi({
    kind: 'screen_message', model: aiModels().fast, system: `${RULES}\nTask: check this chat message between a client and a creator.`, effort: 'low',
    jsonSchema: SCREEN_SCHEMA, maxTokens: 200, userId: m.senderId,
    messages: [{ role: 'user', content: m.body }],
  });
  const v = ai.ok ? parse(ai.json) : null;
  if (!v?.flag) return v;
  await prisma.moderationItem.upsert({
    where: { messageId: m.id },
    create: { ownerId: m.senderId, messageId: m.id, kind: 'message', ...aiFields(v) },
    update: aiFields(v),
  });
  return v;
}

const quiet = (what: string, ctx: Record<string, unknown>) => (err: unknown) => {
  const code = err instanceof AppError ? err.code : undefined;
  if (code !== 'AI_UNAVAILABLE') logger.warn({ err, ...ctx }, `${what} failed`);
};

/** Fire and forget: never blocks or fails the upload. */
export function screenPhotoLater(ownerId: string, url: string, kind: MediaKind): void {
  if (!SCREENED_KINDS.includes(kind)) return;
  setImmediate(() => {
    screenPhoto(ownerId, url, kind).catch(quiet('photo screening', { ownerId, kind }));
  });
}

/** Fire and forget: never blocks or fails sending the message. */
export function screenMessageLater(messageId: string): void {
  setImmediate(() => {
    screenMessage(messageId).catch(quiet('message screening', { messageId }));
  });
}
