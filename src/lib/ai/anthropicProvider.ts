import Anthropic from '@anthropic-ai/sdk';
import { logger } from '../logger';
import { AiProvider, AiRequest, AiResult, AiStopReason, AiTurn, aiUnavailable, setAiProvider } from './provider';

/**
 * The only file that imports the vendor SDK (ADR-0017). The key comes from ANTHROPIC_API_KEY and
 * is never logged. Errors from the SDK become 503 AI_UNAVAILABLE.
 */

const KNOWN_STOPS: AiStopReason[] = ['end_turn', 'max_tokens', 'refusal', 'stop_sequence'];
const stopOf = (s: string | null | undefined): AiStopReason =>
  KNOWN_STOPS.includes(s as AiStopReason) ? (s as AiStopReason) : s === 'model_context_window_exceeded' ? 'max_tokens' : 'other';

type Usage = { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null };
type Block = { type: string; text?: string };

function toResult(content: Block[], usage: Usage, stop: string | null | undefined, wantsJson: boolean): AiResult {
  const text = content.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
  let json: unknown;
  if (wantsJson && stop === 'end_turn') {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return {
    text,
    json,
    // Cached input is billed lower than fresh input; counting it all as input keeps the budget on the safe side.
    inputTokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens,
    stopReason: stopOf(stop),
  };
}

function describe(err: unknown): Record<string, unknown> {
  if (err instanceof Anthropic.APIError) return { type: err.constructor.name, status: err.status, requestId: err.requestID };
  if (err instanceof Anthropic.AnthropicError) return { type: err.constructor.name };
  return { type: 'unknown' };
}

/** Plain text turns stay strings; turns with pictures become image blocks followed by the text. */
function toMessages(turns: AiTurn[]): Anthropic.MessageParam[] {
  return turns.map((t) => {
    if (!t.images?.length) return { role: t.role, content: t.content };
    return {
      role: t.role,
      content: [
        ...t.images.map((img) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: img.mediaType, data: img.base64 } })),
        { type: 'text' as const, text: t.content },
      ],
    };
  });
}

export function createAnthropicProvider(apiKey: string): AiProvider {
  const client = new Anthropic({ apiKey, timeout: 30_000, maxRetries: 2 });

  return {
    name: 'anthropic',
    available: () => true,
    async complete(req: AiRequest): Promise<AiResult> {
      const system = [{ type: 'text' as const, text: req.system, cache_control: { type: 'ephemeral' as const } }];
      const output_config = {
        effort: req.effort,
        ...(req.jsonSchema ? { format: { type: 'json_schema' as const, schema: req.jsonSchema } } : {}),
      };
      const max_tokens = req.maxTokens ?? 1024;
      const messages = toMessages(req.messages);
      try {
        if (req.model.includes('sonnet')) {
          const msg = await client.beta.messages.create({
            model: req.model,
            max_tokens,
            system,
            messages: messages as Anthropic.Beta.BetaMessageParam[],
            output_config,
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
          });
          return toResult(msg.content as Block[], msg.usage, msg.stop_reason, !!req.jsonSchema);
        }
        const msg = await client.messages.create({ model: req.model, max_tokens, system, messages, output_config });
        return toResult(msg.content as Block[], msg.usage, msg.stop_reason, !!req.jsonSchema);
      } catch (err) {
        logger.warn({ ai: describe(err), model: req.model }, 'AI provider error');
        throw aiUnavailable();
      }
    },
  };
}

/** Called at start-up: the real provider when a key is set, otherwise the stub stays (AI answers 503). */
export function installAiProvider(): void {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (key) {
    setAiProvider(createAnthropicProvider(key));
    logger.info('AI provider: anthropic');
  } else {
    setAiProvider(null);
    logger.info('AI provider: none (ANTHROPIC_API_KEY not set)');
  }
}
