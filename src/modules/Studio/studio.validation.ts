import { z } from 'zod';
import { isTimeZone } from './studio.time';

const text = (max: number) => z.string().trim().max(max);
/** Empty text means "nothing". */
const optionalText = (max: number) => text(max).nullish().transform((v) => (v === undefined ? undefined : v || null));
const id = z.string().uuid();
const email = z.string().trim().toLowerCase().email().max(254);
/** Largest amount one Stripe payment takes. */
const cents = z.number().int().min(0).max(99_999_999);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((d) => {
  const t = Date.parse(`${d}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(d);
}, 'This date does not exist');
const instant = z.string().datetime({ offset: true }).transform((s) => new Date(s));

const name = (max = 120) => text(max).min(1, 'Enter a name');

const settings = z.object({
  businessName: optionalText(120),
  logoFileId: id.nullish(),
  address: optionalText(300),
  taxId: z
    .string()
    .trim()
    .max(30)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 .\-/]*$/, 'Use letters, numbers and dashes only')
    .refine((v) => v.replace(/[^A-Za-z0-9]/g, '').length >= 6, 'This tax id is too short')
    .nullish(),
  invoicePrefix: z.string().trim().max(10).regex(/^[A-Za-z0-9-]*$/, 'Use letters, numbers and dashes only').optional(),
  nextInvoiceNo: z.number().int().min(1).max(99_999_999).optional(),
  defaultTerms: text(2000).optional(),
  defaultTaxBp: z.number().int().min(0).max(10_000).optional(),
  remindersOn: z.boolean().optional(),
  reminderDays: z
    .array(z.number().int().min(-30).max(60))
    .max(10)
    .transform((d) => [...new Set(d)].sort((a, b) => a - b))
    .optional(),
  taxSetAsidePct: z.number().int().min(0).max(100).optional(),
  timeZone: z.string().max(64).refine(isTimeZone, 'Unknown time zone').optional(),
  welcomeSeen: z.literal(true).optional(),
  setupDismissed: z.literal(true).optional(),
});

/** Digits, spaces and + - ( ) . with an optional extension, like "+1 (555) 000-1111 x12". */
const isPhone = (v: string) => {
  const main = /^([\d\s+().-]+)(?:(?:extension|ext\.?|x)\s*\d{1,6})?$/i.exec(v)?.[1];
  return !!main && main.replace(/\D/g, '').length >= 7;
};
const phone = optionalText(32).refine((v) => !v || isPhone(v), 'Enter a full phone number');

const clientFields = { phone, company: optionalText(120), notes: text(4000).optional() };
const clientCreate = z.object({ name: name(), email, ...clientFields });
const clientUpdate = z.object({ name: name().optional(), email: email.optional(), ...clientFields });
const clientList = z.object({ q: text(100).optional(), source: z.enum(['MAKORA', 'OWN']).optional() });
/** One bad contact is skipped, it does not stop the others. */
const clientImport = z.object({ contacts: z.array(z.object({ name: z.unknown(), email: z.unknown(), phone: z.unknown() }).partial()).min(1).max(200) });
const contact = z.object({ name: name(), email, phone: phone.catch(null).transform((v) => v || null) });

const projectStatus = z.enum(['INQUIRY', 'BOOKED', 'IN_PROGRESS', 'DELIVERED', 'PAID']);
const projectFields = { status: projectStatus.optional(), dueDate: day.nullish(), priceCents: cents.nullish(), notes: text(4000).optional() };
const projectCreate = z.object({ clientId: id, name: name(), ...projectFields });
const projectUpdate = z.object({ clientId: id.optional(), name: name().optional(), ...projectFields });
const projectList = z.object({ clientId: z.string().max(64).optional(), status: projectStatus.optional() });

const eventFields = { clientId: id.nullish(), place: optionalText(200), reminderMin: z.number().int().min(0).max(10_080).nullish() };
const eventCreate = z.object({ title: name(), startsAt: instant, endsAt: instant, ...eventFields });
const eventUpdate = z.object({ title: name().optional(), startsAt: instant.optional(), endsAt: instant.optional(), ...eventFields });
/** A moment, or a day in the creator's own time zone. A day given as `to` is included. */
const calendar = z.object({ from: z.union([day, instant]), to: z.union([day, instant]) });

const serviceFields = { depositPct: z.number().int().min(0).max(100).optional(), active: z.boolean().optional() };
const duration = z.number().int().min(5).max(1440);
const serviceCreate = z.object({ name: name(80), durationMin: duration, priceCents: cents, ...serviceFields });
const serviceUpdate = z.object({ name: name(80).optional(), durationMin: duration.optional(), priceCents: cents.optional(), ...serviceFields });

const links = { clientId: id.nullish(), projectId: id.nullish(), invoiceId: id.nullish(), contractId: id.nullish() };
const filePresign = z.object({ name: text(300).min(1, 'Enter a name'), mime: z.string().trim().toLowerCase().max(120), sizeBytes: z.number().int().positive(), ...links });
const query = z.string().max(64).optional();
/** `scanning=true` also gives files whose virus scan is not done. Older apps do not know those. */
const fileList = z.object({ scanning: z.enum(['true', 'false']).optional(), clientId: query, projectId: query, invoiceId: query, contractId: query });

export const StudioValidation = {
  settings, clientCreate, clientUpdate, clientList, clientImport, contact, projectCreate, projectUpdate, projectList,
  eventCreate, eventUpdate, calendar, serviceCreate, serviceUpdate, filePresign, fileList,
};

export type TSettingsInput = z.infer<typeof settings>;
export type TClientCreate = z.infer<typeof clientCreate>;
export type TClientUpdate = z.infer<typeof clientUpdate>;
export type TProjectCreate = z.infer<typeof projectCreate>;
export type TProjectUpdate = z.infer<typeof projectUpdate>;
export type TEventCreate = z.infer<typeof eventCreate>;
export type TEventUpdate = z.infer<typeof eventUpdate>;
export type TServiceCreate = z.infer<typeof serviceCreate>;
export type TServiceUpdate = z.infer<typeof serviceUpdate>;
export type TFilePresign = z.infer<typeof filePresign>;
