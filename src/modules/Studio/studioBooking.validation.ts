import { z } from 'zod';
import { cleanText, lineInput } from '../../lib/cleanText';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((d) => {
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(d);
}, 'This date does not exist');

const book = z.object({
  serviceId: z.string().uuid(),
  name: lineInput(120),
  email: z.string().trim().toLowerCase().email().max(254),
  startsAt: z.string().datetime({ offset: true }).transform((s) => new Date(s)),
  message: z.string().max(2000).transform((v) => cleanText(v, true)).pipe(z.string().max(1000)).nullish(),
});
const slots = z.object({ serviceId: z.string().uuid(), date: day });
const link = z.object({ on: z.boolean() });
const list = z.object({ status: z.enum(['AWAITING_DEPOSIT', 'PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED']).optional() });

export const BookingValidation = { book, slots, link, list };
export type TBookInput = z.infer<typeof book>;
