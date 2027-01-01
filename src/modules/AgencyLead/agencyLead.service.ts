import httpStatus from 'http-status';
import { AgencyLeadStatus, Prisma } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { sendEmail, TEmail } from '../../lib/email';
import { logger } from '../../lib/logger';
import { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { withAudit } from '../Admin/admin.audit';
import { csvCell } from '../SignupArea/market.admin';
import { TAgencyLeadInput } from './agencyLead.validation';

export const AGENCY_INBOX = 'hello@getmakora.app';
const DAY_MS = 24 * 60 * 60 * 1000;

const SOURCE_TEXT = { SETTINGS: 'App settings', CODE_SCREEN: 'App code screen', STUDIO: 'Makora Studio', WEBSITE: 'Website' };

/** The lead is saved first; an email that fails is only logged. */
async function mail(leadId: string, email: TEmail) {
  try {
    if (await sendEmail(email)) return;
    logger.warn({ leadId }, 'agency lead email not sent');
  } catch (err) {
    logger.warn({ err, leadId }, 'agency lead email failed');
  }
}

export async function createLead({ website, ...input }: TAgencyLeadInput, userId?: string): Promise<void> {
  // Hidden field: only a bot fills it in. It gets the normal answer.
  if (website?.trim()) return;
  const message = input.message ?? '';
  const before = await prisma.agencyLead.findFirst({
    where: { workEmail: input.workEmail, createdAt: { gt: new Date(Date.now() - DAY_MS) } }, select: { id: true },
  });
  const lead = await prisma.agencyLead.create({ data: { ...input, message, userId: userId ?? null } });
  // Plain text only, so nothing typed in the form can act as a page or a link with another label.
  void mail(lead.id, {
    to: AGENCY_INBOX,
    replyTo: input.workEmail,
    subject: `Agency lead: ${input.agencyName}`,
    text: [
      `Agency: ${input.agencyName}`,
      `Name: ${input.name}`,
      `Email: ${input.workEmail}`,
      `Creators: ${input.creatorsRange}`,
      `From: ${SOURCE_TEXT[input.source]}`,
      '',
      message || 'No message.',
    ].join('\n'),
  });
  // One confirmation a day for an address, without anything from the form: this must not become a way to mail strangers.
  if (before) return;
  void mail(lead.id, {
    to: input.workEmail,
    replyTo: AGENCY_INBOX,
    subject: 'We got your message',
    text: 'Hi,\n\nThank you for writing to Makora about your agency. We got your message and will answer you by email.\n\nIf you did not send it, you can ignore this email.\n\nMakora',
  });
}

const SELECT = {
  id: true, name: true, agencyName: true, workEmail: true, creatorsRange: true, message: true, source: true, status: true, createdAt: true,
} satisfies Prisma.AgencyLeadSelect;
const ORDER = [{ createdAt: 'desc' }, { id: 'desc' }] satisfies Prisma.AgencyLeadOrderByWithRelationInput[];

export type TLeadFilter = { q?: string; status?: string };
function whereOf({ q, status }: TLeadFilter): Prisma.AgencyLeadWhereInput {
  if (status && !Object.keys(AgencyLeadStatus).includes(status)) throw new AppError(httpStatus.BAD_REQUEST, 'Unknown status');
  const text = q?.trim().slice(0, 100);
  const has = { contains: text, mode: 'insensitive' as const };
  return {
    ...(status ? { status: status as AgencyLeadStatus } : {}),
    ...(text ? { OR: [{ name: has }, { agencyName: has }, { workEmail: has }] } : {}),
  };
}

export async function listLeads(p: Page, filter: TLeadFilter) {
  const where = whereOf(filter);
  const [rows, total] = await Promise.all([
    prisma.agencyLead.findMany({ where, select: SELECT, orderBy: ORDER, skip: p.skip, take: p.limit }),
    prisma.agencyLead.count({ where }),
  ]);
  return { rows, total };
}

export async function setLeadStatus(adminId: string, id: string, status: AgencyLeadStatus) {
  const lead = await prisma.agencyLead.findUnique({ where: { id }, select: SELECT });
  if (!lead) throw new AppError(httpStatus.NOT_FOUND, 'Lead not found');
  if (lead.status === status) return lead;
  return withAudit(adminId, 'AGENCY_LEAD_STATUS', `agency-lead:${id}`, { from: lead.status, to: status }, (tx) =>
    tx.agencyLead.update({ where: { id }, data: { status }, select: SELECT }));
}

/** Holds contact details, so each export is in the audit log (without them). */
export async function leadsCsv(adminId: string, filter: TLeadFilter): Promise<string> {
  const rows = await prisma.agencyLead.findMany({ where: whereOf(filter), select: SELECT, orderBy: ORDER });
  await withAudit(adminId, 'AGENCY_LEAD_EXPORT', 'agency-leads', { count: rows.length, status: filter.status ?? null }, async () => undefined);
  const lines = rows.map((r) =>
    [r.createdAt.toISOString(), r.status, r.agencyName, r.name, r.workEmail, r.creatorsRange, r.source, r.message].map(csvCell).join(','));
  return ['createdAt,status,agencyName,name,workEmail,creatorsRange,source,message', ...lines].join('\r\n') + '\r\n';
}
