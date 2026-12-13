import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { aiAvailable, runAi, startOfDay } from '../../lib/ai/ai.service';
import { buildPolicyText } from '../../lib/ai/policy';
import { aiModels, aiUnavailable, AiTurn } from '../../lib/ai/provider';
import { redact } from '../../lib/ai/redact';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { assertNoContact, assertOwnBooking, openTicket } from '../Support/support.service';

/** Last ~10 turns (user + assistant) go back to the model. */
const HISTORY_MESSAGES = 20;

export const AI_INTRO = "I'm Makora's AI assistant.";

const FALLBACK_REPLY =
  "I'm not sure about that one. Tap \"Talk to a person\" and the Makora team will help you.";

const INSTRUCTIONS = `You are Makora's AI assistant, inside the Makora app. You are an AI, not a person; say so if asked.
In the first reply of a conversation, start with: "${AI_INTRO}"
Answer only questions about Makora: booking, cancellations, refunds, Makora credit, fees, payouts, Makora Plus and how the app works.
Use only the policy below. Never invent numbers, rules or features. If the policy does not answer the question, or the question is about a specific booking, payment, dispute, account problem or safety issue, say briefly that a person on the Makora team can help, and set confident to false.
Never promise refunds, credit, money, exceptions, bans or account changes; only the Makora team decides those.
Never ask for or repeat phone numbers, emails, addresses, card numbers or ID documents.
Keep answers short (under 120 words), friendly and plain.
Reply as JSON: {"text": your answer, "confident": true only when the policy clearly answers the question}.`;

const REPLY_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' }, confident: { type: 'boolean' } },
  required: ['text', 'confident'],
  additionalProperties: false,
};

async function usedToday(userId: string): Promise<number> {
  return prisma.aiMessage.count({ where: { role: 'USER', createdAt: { gte: startOfDay() }, conversation: { userId } } });
}

async function remaining(userId: string): Promise<{ limit: number; used: number; left: number }> {
  const limit = await ruleNumber('AI_ASSISTANT_DAILY_MESSAGES');
  const used = await usedToday(userId);
  return { limit, used, left: Math.max(0, limit - used) };
}

async function ownConversation(userId: string, id: string) {
  const c = await prisma.aiConversation.findUnique({ where: { id }, select: { id: true, userId: true } });
  if (!c || c.userId !== userId) throw new AppError(httpStatus.NOT_FOUND, 'Conversation not found');
  return c;
}

const roleOut = (r: string) => (r === 'USER' ? 'user' : 'assistant') as 'user' | 'assistant';

export const AssistantService = {
  async status(userId: string) {
    const [enabled, r] = await Promise.all([aiAvailable(), remaining(userId)]);
    return { enabled, remainingToday: r.left };
  },

  async send(userId: string, input: { conversationId?: string; text: string }) {
    const r = await remaining(userId);
    if (r.left <= 0) {
      throw codedError(httpStatus.TOO_MANY_REQUESTS, 'You have used all assistant messages for today. You can still contact the Makora team.', 'AI_LIMIT_REACHED', { remainingToday: 0 });
    }
    if (!(await aiAvailable())) throw aiUnavailable();

    if (input.conversationId) await ownConversation(userId, input.conversationId);
    const history = input.conversationId
      ? (await prisma.aiMessage.findMany({ where: { conversationId: input.conversationId }, orderBy: { createdAt: 'desc' }, take: HISTORY_MESSAGES })).reverse()
      : [];
    const firstReply = !history.some((m) => m.role === 'ASSISTANT');
    const userText = redact(input.text);
    const messages: AiTurn[] = [...history.map((m) => ({ role: roleOut(m.role), content: m.text })), { role: 'user', content: userText }];
    // The API needs the first turn to be the user's.
    while (messages.length && messages[0].role !== 'user') messages.shift();

    const system = `${INSTRUCTIONS}\n\n${await buildPolicyText()}`;
    const ai = await runAi({ kind: 'assistant', model: aiModels().fast, system, messages, effort: 'low', jsonSchema: REPLY_SCHEMA, maxTokens: 600, userId });

    const parsed = ai.json as { text?: unknown; confident?: unknown } | undefined;
    let text = ai.ok && typeof parsed?.text === 'string' && parsed.text.trim() ? parsed.text.trim() : FALLBACK_REPLY;
    const confident = ai.ok && parsed?.confident === true && text !== FALLBACK_REPLY;
    if (firstReply && !/AI assistant/i.test(text)) text = `${AI_INTRO} ${text}`;

    const saved = await prisma.$transaction(async (tx) => {
      const conv = input.conversationId
        ? await tx.aiConversation.update({ where: { id: input.conversationId }, data: { updatedAt: new Date() } })
        : await tx.aiConversation.create({ data: { userId } });
      await tx.aiMessage.create({ data: { conversationId: conv.id, role: 'USER', text: userText } });
      const reply = await tx.aiMessage.create({ data: { conversationId: conv.id, role: 'ASSISTANT', text } });
      return { conversationId: conv.id, reply };
    });

    return {
      conversationId: saved.conversationId,
      reply: { id: saved.reply.id, text: saved.reply.text, createdAt: saved.reply.createdAt },
      suggestHandoff: !confident,
      remainingToday: Math.max(0, r.left - 1),
    };
  },

  async conversation(userId: string, id: string) {
    await ownConversation(userId, id);
    const messages = await prisma.aiMessage.findMany({ where: { conversationId: id }, orderBy: { createdAt: 'asc' } });
    return { id, messages: messages.map((m) => ({ id: m.id, role: roleOut(m.role), text: m.text, createdAt: m.createdAt })) };
  },

  /** "Talk to a person": opens a ticket with the chat transcript as the first message. Works with AI off. */
  async handoff(userId: string, input: { conversationId?: string; bookingId?: string; message?: string }) {
    if (input.message) assertNoContact({ message: input.message });
    await assertOwnBooking(userId, input.bookingId);

    const bodies: string[] = [];
    if (input.conversationId) {
      await ownConversation(userId, input.conversationId);
      const msgs = await prisma.aiMessage.findMany({ where: { conversationId: input.conversationId }, orderBy: { createdAt: 'asc' } });
      if (msgs.length) {
        const lines = msgs.map((m) => `${m.role === 'USER' ? 'User' : "Makora's AI assistant"}: ${m.text}`);
        bodies.push(`Chat with Makora's AI assistant:\n\n${lines.join('\n\n')}`);
      }
    }
    if (input.message) bodies.push(input.message);
    if (!bodies.length) bodies.push('The user asked to talk to a person.');

    const first = input.message?.trim();
    const subject = first ? (first.length > 80 ? `${first.slice(0, 77)}...` : first) : 'Help request from the assistant';
    return openTicket({ userId, subject, bookingId: input.bookingId, source: 'ASSISTANT_HANDOFF', messages: bodies });
  },
};
