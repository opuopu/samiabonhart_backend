import { z } from 'zod';
import { cleanText, lineInput } from '../../lib/cleanText';
import { MAX_CENTS } from './studioInvoice.money';

const id = z.string().uuid();
const cents = z.number().int().min(0).max(MAX_CENTS);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((d) => {
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(d);
}, 'This date does not exist');

const fields = {
  projectId: id.nullish(),
  lines: z.array(z.object({ description: lineInput(300), qty: z.number().int().min(1).max(10_000), unitPriceCents: cents })).max(100),
  taxBp: z.number().int().min(0).max(10_000),
  discountCents: cents,
  deposit: z
    .discriminatedUnion('type', [
      z.object({ type: z.literal('PERCENT'), value: z.number().int().min(1).max(99) }),
      z.object({ type: z.literal('AMOUNT'), value: z.number().int().min(1).max(MAX_CENTS) }),
    ])
    .nullable(),
  dueDate: day.nullable(),
  notes: z.string().max(4000).transform((v) => cleanText(v, true)).pipe(z.string().max(2000)),
};

const update = z.object({ clientId: id, ...fields }).partial();
const create = update.extend({ clientId: id });
const markPaid = z.object({ amountCents: z.number().int().min(1).max(MAX_CENTS), note: lineInput(200, 0).nullish() });
const refund = z.object({ paymentId: id, amountCents: z.number().int().min(1).max(MAX_CENTS) });
const pay = z.object({ part: z.enum(['DEPOSIT', 'BALANCE', 'FULL']) });

const list = z.object({
  filter: z.enum(['all', 'draft', 'sent', 'overdue', 'paid', 'refunded', 'void']).default('all'),
  clientId: z.string().max(64).optional(),
  projectId: z.string().max(64).optional(),
});
const earnings = z.object({ period: z.enum(['week', 'month', 'year']).default('month'), date: day.optional() });
const range = z.object({ from: day, to: day }).refine((r) => r.from <= r.to, 'The first day must be before the last day');

export const InvoiceValidation = { create, update, markPaid, refund, pay, list, earnings, range };
export type TInvoiceInput = z.infer<typeof update>;
export type TInvoiceCreate = z.infer<typeof create>;
export type TInvoiceList = z.infer<typeof list>;
