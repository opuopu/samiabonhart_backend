import AppError from '../../errors/AppError';
import { aiAvailable, runAi, usedToday } from '../../lib/ai/ai.service';
import { aiModels } from '../../lib/ai/provider';
import { logger } from '../../lib/logger';
import { ruleNumber } from '../../lib/ruleNumber';
import { DiscoveryService, RunQuery } from './discovery.service';
import { CreatorsQuery } from './discovery.validation';

// Smart search (ADR-0018). The model only turns the user's words into the normal search filters;
// the usual Discovery query runs them, so the free/Plus radius, locked teasers and privacy rules
// all still apply. Any AI problem (off, over budget, over the daily limit, bad answer) falls back
// to the plain text search with interpreted: null. It never errors because of the AI.

export type Interpreted = {
  mode?: 'FORME' | 'WITHME' | 'TEACH';
  minPriceCents?: number;
  maxPriceCents?: number;
  skills?: string[];
  availableToday?: boolean;
  minRating?: number;
  trustedOnly?: boolean;
  text?: string;
};

const MODES = ['FORME', 'WITHME', 'TEACH'] as const;

const SCHEMA = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: [...MODES] },
    minPriceCents: { type: 'integer' },
    maxPriceCents: { type: 'integer' },
    skills: { type: 'array', items: { type: 'string' } },
    availableToday: { type: 'boolean' },
    minRating: { type: 'number' },
    trustedOnly: { type: 'boolean' },
    text: { type: 'string' },
  },
  additionalProperties: false,
};

const SYSTEM = `You turn a search typed in the Makora app into search filters. Makora is a marketplace to book local content creators.
Return only the filters the words clearly ask for; leave the rest out. Never guess a location; distance is handled by the app.
- mode: FORME ("make it for me", someone to shoot or edit for me), WITHME ("make it with me", shoot together, collab), TEACH ("teach me", lessons, learn, coaching).
- minPriceCents / maxPriceCents: budget in US cents ("under $100" -> maxPriceCents 10000).
- skills: short skill words like "photographer", "videographer", "reels", "editing", "drone", "TikTok", "food". At most 5.
- availableToday: true for "today", "now", "tonight".
- minRating: 0 to 5 ("top rated" -> 4.5, "4 stars and up" -> 4).
- trustedOnly: true for "trusted", "verified pro", "reliable".
- text: a creator name or handle if one is given, otherwise leave it out.`;

const int = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), max) : undefined);
const clean = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);

/** Keep only well-formed values; drop anything else the model sent. */
export function sanitize(json: unknown): Interpreted {
  if (!json || typeof json !== 'object') return {};
  const j = json as Record<string, unknown>;
  const out: Interpreted = {};
  if (MODES.includes(j.mode as (typeof MODES)[number])) out.mode = j.mode as Interpreted['mode'];
  const min = int(j.minPriceCents, 10_000_000);
  const max = int(j.maxPriceCents, 10_000_000);
  if (min !== undefined) out.minPriceCents = min;
  if (max !== undefined && (min === undefined || max >= min)) out.maxPriceCents = max;
  if (Array.isArray(j.skills)) {
    const skills = j.skills.map((s) => clean(s, 40)).filter((s): s is string => !!s).slice(0, 5);
    if (skills.length) out.skills = skills;
  }
  if (j.availableToday === true) out.availableToday = true;
  if (typeof j.minRating === 'number' && j.minRating > 0) out.minRating = Math.min(5, j.minRating);
  if (j.trustedOnly === true) out.trustedOnly = true;
  const text = clean(j.text, 80);
  if (text) out.text = text;
  return out;
}

async function interpret(userId: string, q: string): Promise<Interpreted | null> {
  try {
    if (!(await aiAvailable())) return null;
    if ((await usedToday(userId, 'smart_search')) >= (await ruleNumber('AI_SEARCH_DAILY'))) return null;
    const ai = await runAi({
      kind: 'smart_search', model: aiModels().fast, system: SYSTEM, effort: 'low', jsonSchema: SCHEMA, maxTokens: 300, userId,
      messages: [{ role: 'user', content: q }],
    });
    if (!ai.ok) return null;
    const out = sanitize(ai.json);
    return Object.keys(out).length ? out : null;
  } catch (err) {
    const code = err instanceof AppError ? err.code : undefined;
    if (code !== 'AI_UNAVAILABLE') logger.warn({ err }, 'smart search interpret failed');
    return null;
  }
}

export async function smartSearch(userId: string, input: Pick<CreatorsQuery, 'lat' | 'lng' | 'limit' | 'radiusMi' | 'anywhere'> & { q: string }) {
  const base: CreatorsQuery = {
    lat: input.lat, lng: input.lng, ...(input.limit ? { limit: input.limit } : {}), ...(input.radiusMi ? { radiusMi: input.radiusMi } : {}), ...(input.anywhere ? { anywhere: true } : {}),
  };
  const interpreted = await interpret(userId, input.q);
  if (!interpreted) {
    return { ...(await DiscoveryService.run(userId, base, input.q)), interpreted: null };
  }
  const { text, ...filters } = interpreted;
  const query: RunQuery = { ...base, ...filters };
  return { ...(await DiscoveryService.run(userId, query, text)), interpreted };
}
