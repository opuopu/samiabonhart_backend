import { z } from 'zod';
import { AgencyLeadSource, AgencyLeadStatus } from '../../../generated/prisma/client';
import { cleanText, lineInput } from '../../lib/cleanText';

const create = z.object({
  body: z.object({
    name: lineInput(120),
    agencyName: lineInput(160),
    workEmail: z.string().trim().toLowerCase().email().max(254),
    creatorsRange: z.enum(['1-10', '11-50', '51-200', '200+']),
    message: z.string().max(4000).transform((v) => cleanText(v, true)).pipe(z.string().max(2000)).nullish(),
    source: z.nativeEnum(AgencyLeadSource),
    website: z.string().nullish(),
  }),
});
const status = z.object({ body: z.object({ status: z.nativeEnum(AgencyLeadStatus) }) });

export const AgencyLeadValidation = { create, status };
export type TAgencyLeadInput = z.infer<typeof create>['body'];
