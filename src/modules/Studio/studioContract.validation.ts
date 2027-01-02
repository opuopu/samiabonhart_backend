import { z } from 'zod';
import { lineInput } from '../../lib/cleanText';
import { TEMPLATE_KEYS } from './studioContract.templates';

const base = {
  title: lineInput(120),
  clientId: z.string().uuid(),
  projectId: z.string().uuid().nullable().optional(),
  // Checked against the template in the service.
  fields: z.record(z.union([z.string().max(4000), z.number(), z.null()])).optional(),
  fileId: z.string().uuid().nullable().optional(),
};

const create = z.object({ body: z.object({ ...base, templateKey: z.enum(TEMPLATE_KEYS) }) });
const update = z.object({ body: z.object(base).partial() });
const agree = z.literal(true, { errorMap: () => ({ message: 'Please agree before you sign.' }) });
// ownsDocument is checked in the service: only an own PDF needs it.
const send = z.object({ body: z.object({ signerName: lineInput(120, 2), agree, ownsDocument: z.boolean().optional() }) });
const sign = z.object({
  body: z.object({
    fullName: lineInput(120, 2),
    agree,
    noPortfolio: z.boolean().optional(),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
  }),
});

export const StudioContractValidation = { create, update, send, sign };
export type TContractCreate = z.infer<typeof create>['body'];
export type TContractUpdate = z.infer<typeof update>['body'];
export type TSend = z.infer<typeof send>['body'];
export type TSign = z.infer<typeof sign>['body'];
