import { z } from 'zod';

const base = z.object({
  title: z.string().trim().min(1).max(80),
  mode: z.enum(['FORME', 'WITHME', 'TEACH']),
  goals: z.array(z.enum(['PHOTO', 'REEL', 'TREND', 'VIRAL', 'EDIT', 'BIZ'])).max(10).default([]),
  durationMin: z.number().int().min(15).max(24 * 60),
  priceCents: z.number().int().positive(), // integer cents; minimum comes from BusinessRule
  active: z.boolean().optional(),
});
const standard = base.extend({ kind: z.literal('STANDARD').optional() });

// ADR-0020: offers creators make themselves. Price limits come from BusinessRule.
const custom = z.object({
  kind: z.literal('CUSTOM'),
  title: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(300),
  durationMin: z.number().refine((n) => [15, 30, 45, 60].includes(n), 'Choose 15, 30, 45 or 60 minutes'),
  format: z.enum(['IN_PERSON', 'VIDEO', 'AUDIO']),
  priceCents: z.number().int().positive().multipleOf(100, 'Use whole dollars'),
  active: z.boolean().optional(),
});

const standardCreate = standard.strict();
const customCreate = custom.strict();
/** Full checks of an edit. The service picks one, because only it knows the kind of the offer. */
export const standardUpdate = standard.partial().strict();
export const customUpdate = custom.partial().strict();

export type TStandardOffer = z.infer<typeof standardCreate>;
export type TCustomOffer = z.infer<typeof customCreate>;

const create = z.object({
  body: z.unknown().transform((body, ctx): TStandardOffer | TCustomOffer => {
    const isCustom = (body as { kind?: unknown } | null | undefined)?.kind === 'CUSTOM';
    const parsed = isCustom ? customCreate.safeParse(body) : standardCreate.safeParse(body);
    if (parsed.success) return parsed.data;
    parsed.error.issues.forEach((issue) => ctx.addIssue(issue));
    return z.NEVER;
  }),
});
const update = z.object({ body: z.record(z.unknown()) });

export const OfferValidation = { create, update };
