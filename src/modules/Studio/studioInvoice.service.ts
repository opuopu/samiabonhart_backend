import { randomBytes } from 'crypto';
import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import config from '../../config';
import { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { readStoredObject } from '../Upload/upload.service';
import { decryptTaxId } from './studio.crypto';
import { firstTimeZone, isMakoraClient, makoraClientError, notFound, ownClient, ownProject, studioSettings } from './studio.rules';
import { stillScanning } from './studio.files.service';
import { downloadLink } from './studio.files.storage';
import { LOGO_MAX_BYTES, STUDIO_FILE_URL_SECONDS } from './studio.fileTypes';
import { putStudioObject, studioKeyPrefix } from './studio.storage';
import { DAY_MS, fromDateOnly, localDay, toDateOnly } from './studio.time';
import { sendInvoiceCopy, sendInvoiceMail } from './studioInvoice.email';
import { allRefunded, assertPayable, depositOf, invoiceTotals, TRefundEntry } from './studioInvoice.money';
import { toPrintable } from './studioContract.pdf';
import { invoicePdf } from './studioInvoice.pdf';
import type { TInvoiceCreate, TInvoiceInput, TInvoiceList } from './studioInvoice.validation';
import { addManualPayment, closeCheckouts, COUNTED, isOverpaid, LANDED, refundStudioPayment, withTarget } from './studioPayment.service';

const conflict = (message: string, code: string) => codedError(httpStatus.CONFLICT, message, code);

const INCLUDE = {
  client: true,
  lines: { orderBy: { sort: 'asc' } },
  payments: { orderBy: { createdAt: 'asc' } },
  reminders: { orderBy: { sentAt: 'asc' } },
  files: { where: { status: 'READY', deletedAt: null }, orderBy: { createdAt: 'asc' } },
  creator: { select: { userId: true, displayName: true, status: true, payoutReady: true, payoutAccountRef: true, user: { select: { email: true, deletedAt: true, suspendedAt: true } }, studio: true } },
} satisfies Prisma.StudioInvoiceInclude;
export type TInvoice = Prisma.StudioInvoiceGetPayload<{ include: typeof INCLUDE }>;

type TParties = { businessName: string; address: string | null; logoFileId: string | null; clientName: string; clientCompany: string | null; clientEmail: string | null };

/** From and to: the copy made when it was sent, or today's details for a draft. */
export function partiesOf(inv: TInvoice): TParties {
  const from = inv.fromSnapshot as Pick<TParties, 'businessName' | 'address' | 'logoFileId'> | null;
  const to = inv.toSnapshot as Pick<TParties, 'clientName' | 'clientCompany' | 'clientEmail'> | null;
  return {
    businessName: inv.creator.studio?.businessName || inv.creator.displayName,
    address: inv.creator.studio?.address ?? null,
    logoFileId: inv.creator.studio?.logoFileId ?? null,
    clientName: inv.client.name,
    clientCompany: inv.client.company,
    // A Makora client's email stays private.
    clientEmail: inv.client.source === 'OWN' ? inv.client.email : null,
    ...from,
    ...to,
  };
}

/**
 * The tax id printed on the invoice: the one it was sent with, or today's for a draft. Only ever kept encrypted,
 * so it is opened here and not in partiesOf.
 */
export function taxIdOf(inv: TInvoice): string | null {
  const from = inv.fromSnapshot as { taxIdEnc?: string | null } | null;
  return decryptTaxId(inv.creatorId, from ? (from.taxIdEnc ?? null) : (inv.creator.studio?.taxIdEnc ?? null));
}

export const payUrlOf = (token: string | null) => (token ? `${config.site_url}/pay/${token}` : null);
export const zoneOf = (inv: TInvoice) => inv.creator.studio?.timeZone ?? 'America/New_York';
/** The balance due. 0 also when everything that was paid went back: then the invoice asks for no money any more. */
export const balanceOf = (i: { status: string; totalCents: number; paidCents: number; refundedCents: number }) =>
  i.status === 'VOID' || allRefunded(i) ? 0 : Math.max(0, i.totalCents - i.paidCents);

/** Invoices that still wait for money. */
export const waitingWhere = () => ({
  status: { in: ['SENT', 'PARTIAL'] }, NOT: { paidCents: { gt: 0 }, refundedCents: { gte: prisma.studioInvoice.fields.paidCents } },
}) satisfies Prisma.StudioInvoiceWhereInput;

/** Invoices whose payments all went back to the client. Their saved status stays what it was: SENT, PARTIAL or PAID. */
export const refundedWhere = () => ({
  status: { in: ['SENT', 'PARTIAL', 'PAID'] }, paidCents: { gt: 0 }, refundedCents: { gte: prisma.studioInvoice.fields.paidCents },
}) satisfies Prisma.StudioInvoiceWhereInput;
/** Paid, and not given back in full. */
export const paidWhere = () => ({ status: 'PAID', NOT: refundedWhere() }) satisfies Prisma.StudioInvoiceWhereInput;

/** Overdue from the day after the due date, in the creator's time zone. */
export function overdueDays(i: { status: string; dueDate: Date | null; paidCents: number; refundedCents: number }, today: string): number {
  if (!i.dueDate || (i.status !== 'SENT' && i.status !== 'PARTIAL') || allRefunded(i)) return 0;
  return Math.max(0, Math.round((fromDateOnly(today).getTime() - i.dueDate.getTime()) / DAY_MS));
}

type TRowSource = Prisma.StudioInvoiceGetPayload<{ include: { client: { select: { name: true } } } }>;
export function invoiceRow(i: TRowSource, today: string) {
  const late = overdueDays(i, today);
  return {
    id: i.id, number: i.number, clientId: i.clientId, clientName: i.client.name, status: i.status, overdue: late > 0, overdueDays: late,
    totalCents: i.totalCents, paidCents: i.paidCents, refundedCents: i.refundedCents, balanceCents: balanceOf(i), dueDate: toDateOnly(i.dueDate), sentAt: i.sentAt, paidAt: i.paidAt,
  };
}

function trailOf(inv: TInvoice) {
  const trail: { kind: string; at: Date; amountCents?: number }[] = [{ kind: 'CREATED', at: inv.createdAt }];
  if (inv.sentAt) trail.push({ kind: 'SENT', at: inv.sentAt });
  if (inv.viewedAt) trail.push({ kind: 'VIEWED', at: inv.viewedAt });
  for (const r of inv.reminders) trail.push({ kind: 'REMINDED', at: r.sentAt });
  for (const p of inv.payments.filter((x) => x.paidAt)) {
    trail.push({ kind: 'PAYMENT', at: p.paidAt as Date, amountCents: p.amountCents });
    const refunds = (Array.isArray(p.refundLog) ? p.refundLog : []) as TRefundEntry[];
    for (const r of refunds) trail.push({ kind: 'REFUND', at: new Date(r.at), amountCents: r.amountCents });
    // Refunds from before the log was kept.
    const older = p.refundedCents - refunds.reduce((n, r) => n + r.amountCents, 0);
    if (older > 0) trail.push({ kind: 'REFUND', at: p.updatedAt, amountCents: older });
    if (p.status === 'DISPUTED') trail.push({ kind: 'DISPUTE', at: p.updatedAt, amountCents: p.amountCents });
  }
  if (inv.voidedAt) trail.push({ kind: 'VOID', at: inv.voidedAt });
  return trail.sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** The deposit as the creator entered it. */
const savedDeposit = (i: { depositPct: number | null; depositCents: number }) =>
  i.depositPct ? { type: 'PERCENT' as const, value: i.depositPct } : i.depositCents ? { type: 'AMOUNT' as const, value: i.depositCents } : null;
const pctOf = (d: TInvoiceInput['deposit']) => (d?.type === 'PERCENT' ? d.value : null);

const landed = (p: { status: string }) => (LANDED as readonly string[]).includes(p.status);

function detail(inv: TInvoice) {
  return {
    ...invoiceRow(inv, localDay(new Date(), zoneOf(inv))),
    projectId: inv.projectId,
    lines: inv.lines.map((l) => ({ description: l.description, qty: l.qty, unitPriceCents: l.unitPriceCents })),
    subtotalCents: inv.subtotalCents, discountCents: inv.discountCents, taxBp: inv.taxBp, taxCents: inv.taxCents,
    depositCents: inv.depositCents, deposit: savedDeposit(inv), notes: inv.notes,
    files: inv.files.map((f) => ({
      id: f.id, name: f.name, mime: f.mime, sizeBytes: f.sizeBytes, clientId: f.clientId, projectId: f.projectId, invoiceId: f.invoiceId, contractId: f.contractId, createdAt: f.createdAt,
    })),
    payments: inv.payments.filter(landed).map((p) => ({
      id: p.id, kind: p.kind, method: p.method, status: p.status, amountCents: p.amountCents, feeCents: p.feeCents, netCents: p.netCents,
      refundedCents: p.refundedCents, note: p.manualNote, paidAt: p.paidAt,
      refundableCents: p.method === 'CARD' && !isOverpaid(p) && (p.status === 'SUCCEEDED' || p.status === 'PARTIALLY_REFUNDED') ? p.amountCents - p.refundedCents : 0,
    })),
    trail: trailOf(inv),
    viewedAt: inv.viewedAt,
    payUrl: payUrlOf(inv.publicToken),
  };
}

async function own(creatorId: string, id: string): Promise<TInvoice> {
  const inv = await prisma.studioInvoice.findFirst({ where: { id, creatorId }, include: INCLUDE });
  if (!inv) throw notFound('Invoice');
  return inv;
}
export const getInvoice = async (creatorId: string, id: string) => detail(await own(creatorId, id));
export const invoiceByToken = (publicToken: string) => prisma.studioInvoice.findUnique({ where: { publicToken }, include: INCLUDE });

export async function listInvoices(creatorId: string, q: TInvoiceList, page: Page) {
  const { timeZone } = await studioSettings(creatorId);
  const today = localDay(new Date(), timeZone);
  const scope = { creatorId, clientId: q.clientId, projectId: q.projectId } satisfies Prisma.StudioInvoiceWhereInput;
  const filters: Record<TInvoiceList['filter'], Prisma.StudioInvoiceWhereInput> = {
    all: {}, draft: { status: 'DRAFT' }, sent: waitingWhere(), overdue: { ...waitingWhere(), dueDate: { lt: fromDateOnly(today) } }, paid: paidWhere(), refunded: refundedWhere(), void: { status: 'VOID' },
  };
  const where = { ...scope, ...filters[q.filter] };
  const [rows, total, waiting, paid] = await Promise.all([
    prisma.studioInvoice.findMany({ where, include: { client: { select: { name: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: page.skip, take: page.limit }),
    prisma.studioInvoice.count({ where }),
    prisma.studioInvoice.aggregate({ where: { ...scope, ...waitingWhere() }, _sum: { totalCents: true, paidCents: true } }),
    prisma.studioInvoice.aggregate({ where: scope, _sum: { paidCents: true, refundedCents: true } }),
  ]);
  return {
    rows: rows.map((r) => invoiceRow(r, today)),
    total,
    totals: {
      waitingCents: (waiting._sum.totalCents ?? 0) - (waiting._sum.paidCents ?? 0),
      paidCents: (paid._sum.paidCents ?? 0) - (paid._sum.refundedCents ?? 0),
    },
  };
}

/** R1, and the client and project must belong together and to this creator. */
async function checkParties(creatorId: string, clientId: string, projectId: string | null | undefined) {
  const client = await ownClient(creatorId, clientId);
  if (await isMakoraClient(creatorId, client)) throw makoraClientError();
  if (projectId) {
    const project = await ownProject(creatorId, projectId);
    if (project.clientId !== clientId) throw codedError(httpStatus.BAD_REQUEST, 'This project belongs to another client.', 'STUDIO_PROJECT_CLIENT');
  }
  return client;
}

const lineRows = (lines: NonNullable<TInvoiceInput['lines']>) => lines.map((l, sort) => ({ ...l, sort }));

export async function createInvoice(creatorId: string, input: TInvoiceCreate) {
  await checkParties(creatorId, input.clientId, input.projectId);
  const settings = await studioSettings(creatorId);
  const { lines = [], discountCents = 0, taxBp = settings.defaultTaxBp } = input;
  const totals = invoiceTotals(lines, discountCents, taxBp);
  const row = await prisma.studioInvoice.create({
    data: {
      creatorId, clientId: input.clientId, projectId: input.projectId ?? null, ...totals, discountCents, taxBp,
      depositCents: depositOf(totals.totalCents, input.deposit ?? null), depositPct: pctOf(input.deposit),
      dueDate: input.dueDate ? fromDateOnly(input.dueDate) : null,
      notes: input.notes ?? settings.defaultTerms,
      lines: { create: lineRows(lines) },
    },
  });
  return getInvoice(creatorId, row.id);
}

const notDraft = () => conflict('Only a draft can be changed. Cancel this invoice and make a new one.', 'STUDIO_INVOICE_SENT');

export async function updateInvoice(creatorId: string, id: string, input: TInvoiceInput) {
  const before = await own(creatorId, id);
  if (before.status !== 'DRAFT') throw notDraft();
  const clientId = input.clientId ?? before.clientId;
  // Another client never keeps the project of the first one.
  const projectId = input.projectId !== undefined ? input.projectId : clientId === before.clientId ? before.projectId : null;
  if (input.clientId || input.projectId) await checkParties(creatorId, clientId, projectId);
  await withTarget<void>({ invoiceId: id }, async (tx) => {
    const inv = await tx.studioInvoice.findUnique({ where: { id }, include: { lines: { orderBy: { sort: 'asc' } } } });
    if (!inv) return notFound('Invoice');
    if (inv.status !== 'DRAFT') return notDraft();
    const lines = input.lines ?? inv.lines;
    const discountCents = input.discountCents ?? inv.discountCents;
    const taxBp = input.taxBp ?? inv.taxBp;
    const totals = invoiceTotals(lines, discountCents, taxBp);
    // Not sent by the app: an amount stays the same, a percent follows the new total.
    const deposit = input.deposit !== undefined ? input.deposit : savedDeposit(inv);
    if (input.lines) await tx.studioInvoiceLine.deleteMany({ where: { invoiceId: id } });
    await tx.studioInvoice.update({
      where: { id },
      data: {
        clientId, projectId, ...totals, discountCents, taxBp, depositCents: depositOf(totals.totalCents, deposit), depositPct: pctOf(deposit),
        ...(input.dueDate !== undefined ? { dueDate: input.dueDate ? fromDateOnly(input.dueDate) : null } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.lines ? { lines: { create: lineRows(input.lines) } } : {}),
      },
    });
  });
  return getInvoice(creatorId, id);
}

export async function deleteInvoice(creatorId: string, id: string) {
  const { count } = await prisma.studioInvoice.deleteMany({ where: { id, creatorId, status: 'DRAFT' } });
  if (!count) {
    await own(creatorId, id);
    throw conflict('Only a draft can be deleted. Cancel this invoice instead.', 'STUDIO_INVOICE_SENT');
  }
  return { deleted: true };
}

/** A new draft with the same content and no due date. */
export async function duplicateInvoice(creatorId: string, id: string) {
  const inv = await own(creatorId, id);
  await checkParties(creatorId, inv.clientId, null);
  const { clientId, projectId, subtotalCents, discountCents, taxBp, taxCents, totalCents, depositCents, depositPct, notes } = inv;
  const row = await prisma.studioInvoice.create({
    data: {
      creatorId, clientId, projectId, subtotalCents, discountCents, taxBp, taxCents, totalCents, depositCents, depositPct, notes,
      lines: { create: inv.lines.map(({ description, qty, unitPriceCents, sort }) => ({ description, qty, unitPriceCents, sort })) },
    },
  });
  return getInvoice(creatorId, row.id);
}

/**
 * Next number of this creator. The settings row stays locked until the invoice is saved with it, so numbers
 * are unique and a failed send leaves no gap. A number already in use (the creator changed the counter) is passed over.
 */
async function nextNumber(tx: Prisma.TransactionClient, creatorId: string): Promise<string> {
  await tx.studioProfile.upsert({ where: { creatorId }, create: { creatorId, ...(await firstTimeZone(creatorId, tx)) }, update: {} });
  for (;;) {
    const s = await tx.studioProfile.update({ where: { creatorId }, data: { nextInvoiceNo: { increment: 1 } }, select: { nextInvoiceNo: true, invoicePrefix: true } });
    const number = `${s.invoicePrefix}${String(s.nextInvoiceNo - 1).padStart(4, '0')}`;
    if (!(await tx.studioInvoice.findFirst({ where: { creatorId, number }, select: { id: true } }))) return number;
  }
}

export async function sendInvoice(creatorId: string, id: string) {
  const before = await own(creatorId, id);
  const alreadySent = () => conflict('This invoice was already sent. Use resend.', 'STUDIO_INVOICE_SENT');
  if (before.status !== 'DRAFT') throw alreadySent();
  const client = await checkParties(creatorId, before.clientId, before.projectId);
  if (!client.email) throw conflict('Add an email address for this client first.', 'STUDIO_CLIENT_NO_EMAIL');
  if (!before.creator.payoutReady || !before.creator.payoutAccountRef) throw conflict('Finish your payout setup before you send an invoice.', 'STUDIO_PAYOUT_NOT_READY');

  await withTarget<void>({ invoiceId: id }, async (tx) => {
    const inv = await tx.studioInvoice.findUnique({ where: { id }, include: INCLUDE });
    if (!inv) return notFound('Invoice');
    if (inv.status !== 'DRAFT') return alreadySent();
    if (inv.clientId !== before.clientId) return conflict('This invoice has just changed. Check it and send again.', 'STUDIO_INVOICE_CHANGED');
    if (await tx.studioFile.count({ where: { invoiceId: id, status: 'SCANNING', deletedAt: null } })) {
      return stillScanning('A file on this invoice is still being checked for viruses. Send it in a minute, or remove the file.');
    }
    if (!inv.lines.length) return codedError(httpStatus.BAD_REQUEST, 'Add at least one line.', 'STUDIO_INVOICE_EMPTY');
    if (inv.dueDate && inv.dueDate < fromDateOnly(localDay(new Date(), zoneOf(inv)))) {
      return codedError(httpStatus.BAD_REQUEST, 'The due date has passed. Pick a new one.', 'STUDIO_INVOICE_DUE_PAST');
    }
    // Worked out once more from the saved lines: this is what the client will pay.
    const totals = invoiceTotals(inv.lines, inv.discountCents, inv.taxBp);
    const depositCents = inv.depositPct ? depositOf(totals.totalCents, savedDeposit(inv)) : inv.depositCents;
    assertPayable(totals.totalCents, depositCents);
    const p = partiesOf(inv);
    const { unsupported } = toPrintable([inv.creator.studio?.invoicePrefix, p.businessName, p.address, p.clientName, p.clientCompany, inv.notes, ...inv.lines.map((l) => l.description)].join('\n'));
    if (unsupported.length) {
      return codedError(httpStatus.BAD_REQUEST, `Please remove these characters, they cannot be shown in the PDF: ${unsupported.slice(0, 10).join(' ')}`, 'STUDIO_INVOICE_TEXT');
    }
    await tx.studioInvoice.update({
      where: { id },
      data: {
        ...totals, depositCents, status: 'SENT', number: await nextNumber(tx, creatorId), sentAt: new Date(), publicToken: randomBytes(32).toString('base64url'),
        fromSnapshot: { businessName: p.businessName, address: p.address, logoFileId: p.logoFileId, taxIdEnc: inv.creator.studio?.taxIdEnc ?? null },
        toSnapshot: { clientName: p.clientName, clientCompany: p.clientCompany, clientEmail: p.clientEmail },
      },
    });
  });
  await mailInvoice(await own(creatorId, id), 'INVOICE');
  return getInvoice(creatorId, id);
}

const open = (inv: { status: string; paidCents: number; refundedCents: number }) => (inv.status === 'SENT' || inv.status === 'PARTIAL') && !allRefunded(inv);
const notOpen = () => conflict('This invoice is not waiting for a payment.', 'STUDIO_INVOICE_NOT_OPEN');

/** Email the invoice or a reminder to the client. Throws a clear error when it did not go out. */
export async function mailInvoice(inv: TInvoice, kind: 'INVOICE' | 'REMINDER', now = new Date()): Promise<void> {
  const p = partiesOf(inv);
  // A corrected address counts, so the client's current one is used.
  const to = inv.client.email ?? p.clientEmail;
  const pdf = kind === 'INVOICE' ? await pdfOf(inv).catch((err) => { logger.warn({ err, invoiceId: inv.id }, 'invoice PDF failed, sent without it'); return null; }) : null;
  try {
    if (!to) throw new Error('The client has no email');
    await sendInvoiceMail({
      kind, to, replyTo: inv.creator.user.email, business: p.businessName, clientName: p.clientName, number: inv.number as string,
      dueCents: balanceOf(inv), depositCents: inv.paidCents ? 0 : inv.depositCents, dueDate: inv.dueDate,
      overdue: overdueDays(inv, localDay(now, zoneOf(inv))) > 0, payUrl: payUrlOf(inv.publicToken) as string, pdf,
    });
  } catch (err) {
    logger.warn({ err, invoiceId: inv.id }, 'invoice email failed');
    throw codedError(httpStatus.BAD_GATEWAY, 'The email did not go out. Check the address and press resend.', 'STUDIO_EMAIL_FAILED');
  }
  if (kind === 'INVOICE') await copyToCreator(inv, p.clientName, pdf);
}

/** Once per invoice, after the client's email went out. It never fails the send. */
async function copyToCreator(inv: TInvoice, clientName: string, pdf: Buffer | null): Promise<void> {
  const claim = (from: Date | null, to: Date | null) => prisma.studioInvoice.updateMany({ where: { id: inv.id, creatorCopyAt: from }, data: { creatorCopyAt: to } });
  const at = new Date();
  try {
    if (!(await claim(null, at)).count) return;
    const sent = await sendInvoiceCopy({ to: inv.creator.user.email, clientName, number: inv.number as string, totalCents: inv.totalCents, dueDate: inv.dueDate, pdf }).catch((err) => {
      logger.warn({ err, invoiceId: inv.id }, 'invoice copy to the creator failed');
      return false;
    });
    if (!sent) await claim(at, null); // a resend tries again
  } catch (err) {
    logger.warn({ err, invoiceId: inv.id }, 'invoice copy to the creator failed');
  }
}

export async function resendInvoice(creatorId: string, id: string) {
  const inv = await own(creatorId, id);
  if (!open(inv)) throw notOpen();
  await mailInvoice(inv, 'INVOICE');
  return getInvoice(creatorId, id);
}

/**
 * Send one reminder at most once for `kind`. The log row is written first, while the invoice is locked and
 * still open; it is taken back only when the email failed. False when it was already sent or nothing is due.
 */
export async function remindOnce(inv: TInvoice, kind: string, now = new Date()): Promise<boolean> {
  const claimed = await withTarget<boolean>({ invoiceId: inv.id }, async (tx) => {
    const row = await tx.studioInvoice.findUnique({ where: { id: inv.id }, select: { status: true, paidCents: true, refundedCents: true } });
    if (!row || !open(row)) return false;
    return (await tx.studioReminderLog.createMany({ data: [{ invoiceId: inv.id, kind, sentAt: now }], skipDuplicates: true })).count === 1;
  });
  if (!claimed) return false;
  try {
    await mailInvoice(await own(inv.creatorId, inv.id), 'REMINDER', now);
  } catch (err) {
    await prisma.studioReminderLog.deleteMany({ where: { invoiceId: inv.id, kind } });
    throw err;
  }
  return true;
}

export async function remindInvoice(creatorId: string, id: string) {
  const inv = await own(creatorId, id);
  if (!open(inv)) throw notOpen();
  if (!(await remindOnce(inv, `manual:${localDay(new Date(), zoneOf(inv))}`))) throw conflict('You already sent a reminder today.', 'STUDIO_REMINDED_TODAY');
  return getInvoice(creatorId, id);
}

export async function voidInvoice(creatorId: string, id: string) {
  await own(creatorId, id);
  await withTarget<void>({ invoiceId: id }, async (tx, news) => {
    await closeCheckouts(tx, { invoiceId: id }, news);
    const inv = await tx.studioInvoice.findUniqueOrThrow({ where: { id }, select: { status: true } });
    // Money that went back in full no longer stands in the way.
    const kept = await tx.studioPayment.count({ where: { AND: [COUNTED, { invoiceId: id, status: { not: 'REFUNDED' } }] } });
    if (kept) return conflict('Something was already paid on this invoice, so it cannot be cancelled.', 'STUDIO_INVOICE_PAID');
    if (inv.status === 'DRAFT') return conflict('This is a draft. Delete it instead.', 'STUDIO_INVOICE_DRAFT');
    if (inv.status === 'VOID') return notOpen();
    await tx.studioInvoice.update({ where: { id }, data: { status: 'VOID', voidedAt: new Date() } });
  });
  return getInvoice(creatorId, id);
}

export async function markPaid(creatorId: string, id: string, input: { amountCents: number; note?: string | null }) {
  await own(creatorId, id);
  await withTarget<void>({ invoiceId: id }, async (tx, news) => (await addManualPayment(tx, id, input.amountCents, input.note || null, news)) ?? undefined);
  return getInvoice(creatorId, id);
}

export async function refundInvoice(creatorId: string, id: string, input: { paymentId: string; amountCents: number }) {
  await own(creatorId, id);
  await refundStudioPayment(id, input.paymentId, input.amountCents);
  return getInvoice(creatorId, id);
}

/** The creator's own logo file, or null. */
export const logoFile = (creatorId: string, fileId: string | null) =>
  fileId ? prisma.studioFile.findFirst({ where: { id: fileId, creatorId, status: 'READY', deletedAt: null, mime: { startsWith: 'image/' } } }) : null;

async function pdfOf(inv: TInvoice): Promise<Buffer> {
  const p = partiesOf(inv);
  const zone = zoneOf(inv);
  const file = await logoFile(inv.creatorId, p.logoFileId);
  const logo = file ? await readStoredObject(file.storageKey, LOGO_MAX_BYTES).catch(() => null) : null;
  return invoicePdf({
    number: inv.number, business: p.businessName, address: p.address, taxId: taxIdOf(inv), logo: logo?.bytes ?? null,
    client: { name: p.clientName, company: p.clientCompany, email: p.clientEmail },
    sentAt: inv.sentAt ? localDay(inv.sentAt, zone) : null, dueDate: toDateOnly(inv.dueDate), lines: inv.lines,
    subtotalCents: inv.subtotalCents, discountCents: inv.discountCents, taxBp: inv.taxBp, taxCents: inv.taxCents, totalCents: inv.totalCents,
    depositCents: inv.depositCents, paidCents: inv.paidCents, refundedCents: inv.refundedCents, balanceCents: balanceOf(inv), notes: inv.notes, isVoid: inv.status === 'VOID',
  });
}

/** Put a file we made in private storage and answer with a short link. */
export async function storeAndLink(key: string, bytes: Buffer, mime: string, fileName: string) {
  if (!process.env.S3_BUCKET) throw codedError(httpStatus.SERVICE_UNAVAILABLE, 'File storage is not available right now. Try again later.', 'STUDIO_STORAGE_OFF');
  await putStudioObject(key, bytes, mime);
  return { url: await downloadLink(key, { name: fileName, mime, inline: false }), expiresIn: STUDIO_FILE_URL_SECONDS };
}

export async function invoicePdfLink(creatorId: string, id: string) {
  const inv = await own(creatorId, id);
  return storeAndLink(`${studioKeyPrefix(creatorId)}invoices/${id}.pdf`, await pdfOf(inv), 'application/pdf', `Invoice ${inv.number ?? 'draft'}.pdf`);
}

