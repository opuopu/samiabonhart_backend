import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { checkContact } from '../../lib/contactBlocker';
import { runAi, usedToday } from '../../lib/ai/ai.service';
import { aiModels } from '../../lib/ai/provider';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';

// Bio help for creators (ADR-0018). Only suggests text; the creator edits and saves it through the
// normal profile update, which runs the contact blocker again. The suggestion itself never contains
// contact details: blocked sentences are dropped, and if nothing is left the model gets one retry.

export type BioTone = 'friendly' | 'professional';

const SYSTEM = `You help a content creator on Makora (a marketplace where clients book local creators for photos, reels and lessons) write a short profile bio.
Write in first person, 2-4 sentences, under 400 characters, plain and warm. Use only the facts given; do not invent awards, clients, numbers or years.
Never include phone numbers, emails, links, social media handles, app or platform names, or ask people to contact or pay outside Makora.
Return only the bio text, no quotes or headings.`;

const sentences = (s: string) => s.match(/[^.!?\n]+[.!?]*/g)?.map((x) => x.trim()).filter(Boolean) ?? [];

/** Drop every sentence the contact blocker (R8) would stop. */
export function stripContact(text: string): string {
  return sentences(text).filter((x) => !checkContact(x).blocked).join(' ').trim();
}

export const AiHelpService = {
  async bioSuggest(userId: string, input: { draft?: string; tone?: BioTone }) {
    const creator = await prisma.creatorProfile.findUnique({
      where: { userId },
      select: { displayName: true, city: true, skills: true, languages: true, gear: true, level: true },
    });
    if (!creator) throw new AppError(httpStatus.FORBIDDEN, 'Only creators can use bio help');

    const limit = await ruleNumber('AI_BIO_DAILY');
    if ((await usedToday(userId, 'bio_suggest')) >= limit) {
      throw codedError(httpStatus.TOO_MANY_REQUESTS, 'You have used all bio suggestions for today.', 'AI_LIMIT_REACHED', { remainingToday: 0 });
    }

    const tone = input.tone ?? 'friendly';
    const facts = [
      `Name: ${creator.displayName}`,
      creator.city ? `City: ${creator.city}` : null,
      creator.skills.length ? `Skills: ${creator.skills.join(', ')}` : null,
      creator.languages.length ? `Languages: ${creator.languages.join(', ')}` : null,
      creator.gear.length ? `Gear: ${creator.gear.join(', ')}` : null,
      creator.level ? `Level: ${creator.level}` : null,
      `Tone: ${tone}`,
      input.draft?.trim() ? `Their draft to improve:\n${input.draft.trim()}` : 'No draft yet; write one from the facts.',
    ].filter(Boolean).join('\n');

    const ask = async (extra = '') => {
      const ai = await runAi({
        kind: 'bio_suggest', model: aiModels().fast, system: SYSTEM + extra, effort: 'low', maxTokens: 300, userId,
        messages: [{ role: 'user', content: facts }],
      });
      return ai.ok ? stripContact(ai.text) : '';
    };

    let suggestion = await ask();
    if (!suggestion) suggestion = await ask('\nThe last answer broke the rules on contact details. Write it again with none.');
    if (!suggestion) throw codedError(httpStatus.BAD_GATEWAY, 'No suggestion this time. Try again or write it yourself.', 'AI_NO_RESULT');
    return { suggestion: suggestion.slice(0, 500) };
  },
};
