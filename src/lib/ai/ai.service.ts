import AppError from '../../errors/AppError';
import { logger } from '../logger';
import { prisma } from '../prisma';
import { ruleBool, ruleNumber } from '../ruleNumber';
import { AiEffort, aiUnavailable, AiStopReason, AiTurn, costMicros, getAiProvider } from './provider';
import { redact } from './redact';

export type AiKind =
  | 'assistant' | 'ticket_draft' | 'creator_summary' | 'dispute_summary' | 'report_urgency'
  | 'bio_suggest' | 'smart_search' | 'translate' | 'screen_photo' | 'screen_message';

export type RunAiInput = {
  kind: AiKind;
  model: string;
  system: string;
  messages: AiTurn[];
  effort: AiEffort;
  jsonSchema?: Record<string, unknown>;
  maxTokens?: number;
  /** The user the call is about (assistant user, ticket owner, creator ...). */
  userId?: string | null;
  /** The admin who asked, for admin tools. */
  actorId?: string | null;
};

/** ok=false when the model refused, ran out of room, or sent JSON we could not read. */
export type RunAiResult = {
  ok: boolean;
  text: string;
  json?: unknown;
  stopReason: AiStopReason;
  aiLogId: string;
};

const startOfMonth = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
export const startOfDay = (d = new Date()) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Provider spend this calendar month (UTC), in micro-dollars. */
export async function monthCostMicros(): Promise<number> {
  const agg = await prisma.aiLog.aggregate({ _sum: { costMicros: true }, where: { createdAt: { gte: startOfMonth() } } });
  return agg._sum.costMicros ?? 0;
}

/** Kill switch, provider set up, and monthly budget. Never throws. */
export async function aiAvailable(): Promise<boolean> {
  try {
    if (!(await ruleBool('AI_ENABLED'))) return false;
    if (!getAiProvider().available()) return false;
    const budgetCents = await ruleNumber('AI_MONTHLY_BUDGET_CENTS');
    return (await monthCostMicros()) < budgetCents * 10_000;
  } catch (err) {
    logger.warn({ err }, 'AI availability check failed');
    return false;
  }
}

const transcript = (messages: AiTurn[]) =>
  messages.map((m) => `${m.role}: ${m.images?.length ? `[${m.images.length} image(s)] ` : ''}${m.content}`).join('\n\n');

/**
 * The one way to call the AI. Checks the kill switch, provider and budget (503 AI_UNAVAILABLE),
 * redacts every message again, and writes one AiLog row per call. Returns text only: callers
 * never let the result change money, bans, approvals or statuses.
 */
export async function runAi(input: RunAiInput): Promise<RunAiResult> {
  if (!(await aiAvailable())) throw aiUnavailable();
  const provider = getAiProvider();
  const messages = input.messages.map((m) => ({ role: m.role, content: redact(m.content), ...(m.images?.length ? { images: m.images } : {}) }));
  const requestText = transcript(messages);
  const base = { kind: input.kind, userId: input.userId ?? null, actorId: input.actorId ?? null, model: input.model, requestText };

  let result;
  try {
    result = await provider.complete({
      model: input.model,
      system: input.system,
      messages,
      effort: input.effort,
      jsonSchema: input.jsonSchema,
      maxTokens: input.maxTokens,
    });
  } catch (err) {
    const code = err instanceof AppError ? (err.code ?? String(err.statusCode)) : 'provider_error';
    logger.warn({ kind: input.kind, code }, 'AI provider call failed');
    await prisma.aiLog.create({ data: { ...base, responseText: `[error] ${code}` } }).catch(() => undefined);
    throw aiUnavailable();
  }

  let ok = result.stopReason !== 'refusal' && result.stopReason !== 'max_tokens';
  let json = result.json;
  if (ok && input.jsonSchema && json === undefined) {
    try {
      json = JSON.parse(result.text);
    } catch {
      ok = false;
    }
  }

  const log = await prisma.aiLog.create({
    data: {
      ...base,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      costMicros: costMicros(input.model, result.inputTokens, result.outputTokens),
      responseText: result.stopReason === 'refusal' ? `[refusal] ${result.text}` : result.text,
    },
  });
  return { ok, text: result.text, json: ok ? json : undefined, stopReason: result.stopReason, aiLogId: log.id };
}

/** AI calls of this kind the user made today (UTC), from AiLog. */
export async function usedToday(userId: string, kind: AiKind): Promise<number> {
  return prisma.aiLog.count({ where: { userId, kind, createdAt: { gte: startOfDay() } } });
}
