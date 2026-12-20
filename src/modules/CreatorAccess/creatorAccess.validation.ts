import { z } from 'zod';
import { BULK_CODES_MAX, CODE_PATTERN } from './creatorAccess.constant';

const redeem = z.object({ body: z.object({ code: z.string().trim().min(1).max(64) }).strict() });

// ADR-0013 field names (whatYouCreate, workUrl); note and socialUrl still accepted.
const createRequest = z.object({
  body: z
    .object({
      name: z.string().trim().min(1).max(80),
      email: z.string().trim().toLowerCase().email().max(200).optional(),
      city: z.string().trim().min(1).max(80),
      whatYouCreate: z.string().trim().max(500).optional(),
      workUrl: z.string().trim().url().max(300).optional(),
      socialUrl: z.string().trim().url().max(300).optional(),
      note: z.string().trim().max(500).optional(),
    })
    .strict(),
});

const codeField = z
  .string()
  .trim()
  .transform((s) => s.toUpperCase())
  .refine((s) => CODE_PATTERN.test(s), { message: 'Use 4-32 letters, digits or dashes' });

// Who a code is for (ADR-0021).
const personName = z.string().trim().min(1).max(80).optional();
const city = z.string().trim().min(1).max(80).optional();
const email = z.string().trim().toLowerCase().email().max(200).optional();

const createCode = z.object({
  body: z
    .object({
      code: codeField.optional(),
      kind: z.enum(['AGENCY', 'PERSONAL']).optional(),
      agencyName: z.string().trim().min(1).max(120).optional(),
      note: z.string().trim().max(200).optional(),
      maxUses: z.number().int().min(1).max(100_000).optional(),
      expiresAt: z.coerce.date().optional(),
      personName, city, email,
      grantsPlus: z.boolean().optional(),
    })
    .strict()
    .refine((b) => b.kind === 'PERSONAL' || (b.personName === undefined && b.email === undefined), {
      message: 'personName and email are only for PERSONAL codes',
    }),
});

const bulkCodes = z.object({
  body: z
    .object({
      grantsPlus: z.boolean().optional(),
      expiresAt: z.coerce.date().optional(),
      people: z.array(z.object({ personName, city, email }).strict()).min(1).max(BULK_CODES_MAX),
    })
    .strict(),
});

const sendCode = z.object({ body: z.object({ email }).strict().default({}) });

const updateCode = z.object({
  body: z
    .object({
      note: z.string().trim().max(200).nullable(),
      maxUses: z.number().int().min(1).max(100_000).nullable(),
      expiresAt: z.coerce.date().nullable(),
      active: z.boolean(),
    })
    .partial()
    .strict(),
});

const decline = z.object({ body: z.object({ reason: z.string().trim().min(1).max(500) }).strict() });

export const CreatorAccessValidation = { redeem, check: redeem, createRequest, createCode, bulkCodes, sendCode, updateCode, decline };
