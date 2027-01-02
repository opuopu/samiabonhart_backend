import { z } from 'zod';

export const strikeSchema = z.object({
  body: z.object({ reason: z.string().min(1).max(500), level: z.enum(['WARNING', 'TRUSTED_LOSS', 'REMOVAL']).optional() }),
});
export const strikeLiftSchema = z.object({ body: z.object({ reason: z.string().trim().max(500).optional() }).default({}) });
export const verificationSchema = z.object({
  body: z.object({ decision: z.enum(['APPROVE', 'REJECT', 'ASK_MORE']), reason: z.string().max(500).optional() })
    .refine((b) => b.decision !== 'ASK_MORE' || !!b.reason?.trim(), { message: 'Say what the creator needs to add', path: ['reason'] }),
});
export const disputeSchema = z.object({
  body: z.object({ resolution: z.enum(['REFUND', 'RELEASE', 'SPLIT']), clientCents: z.number().int().min(0).optional(), note: z.string().max(1000).optional() }),
});
export const reportUpdateSchema = z.object({
  body: z.object({ status: z.enum(['REVIEWING', 'ACTIONED', 'DISMISSED']), strikeReason: z.string().min(1).max(500).optional() }),
});
// The reason goes to the host and the people with a seat.
const eventReason = z.string().trim().max(500).optional().transform((v) => v || undefined);
export const meetupApprovalSchema = z.object({ body: z.object({ approved: z.boolean(), reason: eventReason }) });
export const eventCancelSchema = z.object({ body: z.object({ reason: eventReason }).default({}) });
export const promoCreateSchema = z.object({
  body: z.object({
    code: z.string().min(3).max(32),
    amountCents: z.number().int().positive().optional(),
    percent: z.number().int().min(1).max(100).optional(),
    expiresAt: z.coerce.date().optional(),
    maxUses: z.number().int().positive().optional(),
  }).refine((b) => (b.amountCents == null) !== (b.percent == null), { message: 'Give amountCents or percent, not both' }),
});
export const promoUpdateSchema = z.object({
  body: z.object({
    amountCents: z.number().int().positive().nullable().optional(),
    percent: z.number().int().min(1).max(100).nullable().optional(),
    expiresAt: z.coerce.date().nullable().optional(),
    maxUses: z.number().int().positive().nullable().optional(),
  }),
});
export const ruleSchema = z.object({ body: z.object({ value: z.unknown().refine((v) => v !== undefined, 'value is required'), note: z.string().max(300).optional() }) });
// Empty text clears it.
const cityLine = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v === '' ? null : v));
const cityText = { label: cityLine(80), region: cityLine(40) };
const coordinate = (name: string, max: number) => {
  const message = `${name} must be a number from -${max} to ${max}`;
  return z.number({ invalid_type_error: message }).min(-max, message).max(max, message).optional();
};
const point = { lat: coordinate('Latitude', 90), lng: coordinate('Longitude', 180) };
export const WHOLE_POINT = 'Give both latitude and longitude, or neither';
export const cityCreateSchema = z.object({
  body: z.object({ name: z.string().min(1), country: z.string().min(2), active: z.boolean().optional(), currency: z.string().optional(), units: z.enum(['mi', 'km']).optional(), ...point, signupOpen: z.boolean().optional(), signupRadiusMi: z.number().int().min(5).max(500).optional(), ...cityText })
    .refine((b) => (b.lat === undefined) === (b.lng === undefined), { message: WHOLE_POINT, path: ['lat'] }),
});
export const cityUpdateSchema = z.object({
  body: z.object({ name: z.string().min(1).optional(), country: z.string().min(2).optional(), active: z.boolean().optional(), currency: z.string().optional(), units: z.enum(['mi', 'km']).optional(), ...point, signupOpen: z.boolean().optional(), signupRadiusMi: z.number().int().min(5).max(500).optional(), ...cityText }),
});

// ADR-0013: Featured and free Plus (ADMIN only, audited).
export const featureSchema = z.object({ body: z.object({ featured: z.boolean() }).strict() });
export const grantPlusSchema = z.object({ body: z.object({ days: z.number().int().min(1).max(3650).optional() }).strict() });

// Suspend an account for now (ADMIN only, audited).
export const suspendSchema = z.object({ body: z.object({ reason: z.string().trim().min(1).max(500) }).strict() });

// ADR-0020: hide a custom offer (ADMIN only, audited).
export const offerHideSchema = z.object({ body: z.object({ reason: z.string().trim().min(1).max(500) }).strict() });
