import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { runAi, usedToday } from '../../lib/ai/ai.service';
import { aiModels } from '../../lib/ai/provider';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { getConversation, getThread } from './message.service';

// Message translation (ADR-0018). Only the two people in the thread can ask. Text is redacted
// before it goes to the AI; results are cached per message and language, and a cache hit is free.

const LANG = /^[a-z]{2,3}(?:-[a-z0-9]{2,4})?$/;

/** "pt-BR" -> "pt-br"; anything that is not a language tag gives null. */
export function normLang(v: string | null | undefined): string | null {
  const s = (v ?? '').trim().toLowerCase().replace('_', '-');
  return LANG.test(s) ? s : null;
}

/** First language in an Accept-Language header, or 'en'. */
export function defaultLang(acceptLanguage?: string | null): string {
  const first = (acceptLanguage ?? '').split(',')[0]?.split(';')[0];
  return normLang(first) ?? 'en';
}

const SCHEMA = {
  type: 'object',
  properties: { sourceLang: { type: 'string' }, text: { type: 'string' } },
  required: ['sourceLang', 'text'],
  additionalProperties: false,
};

export async function translateMessage(messageId: string, userId: string, input: { target?: string; acceptLanguage?: string | null }) {
  const targetLang = input.target ? normLang(input.target) : defaultLang(input.acceptLanguage);
  if (!targetLang) throw new AppError(httpStatus.BAD_REQUEST, 'Unknown target language');

  const m = await prisma.message.findUnique({
    where: { id: messageId },
    select: { id: true, body: true, bookingId: true, conversationId: true, blocked: true },
  });
  if (!m || m.blocked) throw new AppError(httpStatus.NOT_FOUND, 'Message not found');
  if (m.bookingId) await getThread(m.bookingId, userId);
  else if (m.conversationId) await getConversation(m.conversationId, userId);
  else throw new AppError(httpStatus.NOT_FOUND, 'Message not found');

  if (!m.body.trim()) throw new AppError(httpStatus.BAD_REQUEST, 'This message has no text to translate');

  const cached = await prisma.messageTranslation.findUnique({ where: { messageId_targetLang: { messageId, targetLang } } });
  if (cached) return { text: cached.text, sourceLang: cached.sourceLang, targetLang, cached: true };

  const limit = await ruleNumber('AI_TRANSLATE_DAILY');
  if ((await usedToday(userId, 'translate')) >= limit) {
    throw codedError(httpStatus.TOO_MANY_REQUESTS, 'You have used all translations for today.', 'AI_LIMIT_REACHED', { remainingToday: 0 });
  }

  const ai = await runAi({
    kind: 'translate', model: aiModels().fast, effort: 'low', jsonSchema: SCHEMA, maxTokens: 1000, userId,
    system: `You translate chat messages between a client and a content creator on Makora.
Translate the user's message into the language with code "${targetLang}". Keep the meaning, tone and emoji; do not add or explain anything.
Tags like [phone], [email], [link], [handle], [address] stay exactly as they are.
"sourceLang": the language code of the original (for example "en", "es", "pt-br"). If it is already in the target language, return it unchanged.`,
    messages: [{ role: 'user', content: m.body }],
  });
  const j = (ai.ok ? ai.json : null) as { sourceLang?: unknown; text?: unknown } | null;
  if (!j || typeof j.text !== 'string' || !j.text.trim()) {
    throw codedError(httpStatus.BAD_GATEWAY, 'The translation did not work this time. Try again.', 'AI_NO_RESULT');
  }
  const sourceLang = normLang(typeof j.sourceLang === 'string' ? j.sourceLang : '') ?? 'und';
  const row = await prisma.messageTranslation.upsert({
    where: { messageId_targetLang: { messageId, targetLang } },
    create: { messageId, targetLang, sourceLang, text: j.text.trim() },
    update: {},
  });
  return { text: row.text, sourceLang: row.sourceLang, targetLang, cached: false };
}
