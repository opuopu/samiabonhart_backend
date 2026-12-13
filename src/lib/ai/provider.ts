import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';

/** How hard the model should think. Chat and classify use low, admin summaries medium. */
export type AiEffort = 'low' | 'medium' | 'high';

/** A picture sent with a user turn, as base64 (no data: prefix). */
export type AiImage = { mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'; base64: string };

export type AiTurn = { role: 'user' | 'assistant'; content: string; images?: AiImage[] };

export type AiRequest = {
  model: string;
  /** Stable instructions first: the provider marks this block for prompt caching. */
  system: string;
  messages: AiTurn[];
  effort: AiEffort;
  /** JSON Schema for a structured answer. When set, the result carries `json`. */
  jsonSchema?: Record<string, unknown>;
  maxTokens?: number;
};

export type AiStopReason = 'end_turn' | 'max_tokens' | 'refusal' | 'stop_sequence' | 'other';

export type AiResult = {
  text: string;
  json?: unknown;
  inputTokens: number;
  outputTokens: number;
  stopReason: AiStopReason;
};

/**
 * The only seam between Makora and an AI vendor. A vendor file implements this and calls
 * setAiProvider() at start-up; nothing else in the code base talks to a vendor SDK.
 */
export interface AiProvider {
  readonly name: string;
  /** False when the vendor is not set up (no SDK or no API key); callers then answer 503. */
  available(): boolean;
  complete(req: AiRequest): Promise<AiResult>;
}

export const AI_UNAVAILABLE_MESSAGE = 'The assistant is not available right now. You can still contact the Makora team.';

export const aiUnavailable = () => codedError(httpStatus.SERVICE_UNAVAILABLE, AI_UNAVAILABLE_MESSAGE, 'AI_UNAVAILABLE');

/** Used until a vendor provider is installed and set up. Every call answers 503 AI_UNAVAILABLE. */
export const stubProvider: AiProvider = {
  name: 'none',
  available: () => false,
  complete: async () => {
    throw aiUnavailable();
  },
};

let current: AiProvider = stubProvider;

export const getAiProvider = (): AiProvider => current;

/** Install a vendor provider (or a fake in tests). Pass null to go back to the stub. */
export const setAiProvider = (p: AiProvider | null): void => {
  current = p ?? stubProvider;
};

/** Model ids are config, not code. */
export const aiModels = () => ({
  fast: process.env.AI_MODEL_FAST || 'claude-haiku-5-5',
  smart: process.env.AI_MODEL_SMART || 'claude-sonnet-5-5',
});

/** US dollars per million tokens, as [input, output]. Unknown models are priced like the smart one. */
const PRICES: Record<string, [number, number]> = {
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-sonnet-5-5': [2, 10],
};

/** Cost in micro-dollars (1 USD = 1,000,000). $1 per million tokens is 1 micro-dollar per token. */
export function costMicros(model: string, inputTokens: number, outputTokens: number): number {
  const [inRate, outRate] = PRICES[model] ?? PRICES['claude-sonnet-5-5'];
  return Math.ceil(inputTokens * inRate + outputTokens * outRate);
}
