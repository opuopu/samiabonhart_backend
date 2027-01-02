import { createHash } from 'crypto';
import httpStatus from 'http-status';
import { Prisma, StudioContractStatus } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { notFound } from './studio.rules';
import { studioKeyPrefix } from './studio.storage';
import type { TSignatures } from './studioContract.brandPdf';
import { CONSENT_TEXT, documentText, hasPortfolioClause, OLD_CONSENT_TEXT, OWN_PDF, TDocument } from './studioContract.templates';

export const INCLUDE = {
  client: { select: { id: true, name: true, company: true, email: true, source: true, makoraUserId: true, archivedAt: true } },
  creator: {
    select: {
      id: true, userId: true, displayName: true, status: true, studio: { select: { businessName: true, timeZone: true } },
      user: { select: { email: true, deletedAt: true, suspendedAt: true } },
    },
  },
} satisfies Prisma.StudioContractInclude;
export type TContract = Prisma.StudioContractGetPayload<{ include: typeof INCLUDE }>;

export type TSigner = { ip: string; device: string };

/** Kept with the contract and never sent out as it is. SENT holds who it was from and to at that moment, and the creator's signature. */
export type TAudit = {
  kind: 'SENT' | 'RESENT' | 'VIEWED' | 'SIGNED' | 'DECLINED' | 'EXPIRED' | 'VOID' | 'MAILED_CLIENT' | 'MAILED_CREATOR';
  at: string; ip?: string; device?: string; hash?: string;
  clientEmail?: string; clientName?: string; clientCompany?: string | null; creatorName?: string; businessName?: string | null;
  /** SENT: the creator signed with this name and consent. Missing on contracts sent before the creator signed too. */
  signerName?: string; consent?: string;
  /** SENT, own PDF: the SHA-256 of the file, and what the creator confirmed. */
  fileHash?: string; ownsDocument?: boolean;
  /** SIGNED: the client ticked "no portfolio use". */
  noPortfolio?: boolean;
};
export const auditOf = (c: { audit: unknown }) => (Array.isArray(c.audit) ? c.audit : []) as TAudit[];
export const withEntry = (c: { audit: unknown }, entry: TAudit) => [...auditOf(c), entry] as unknown as Prisma.InputJsonValue;

/** Names and address as they were when the contract was sent. `from` is the name the creator goes by. */
export function partiesOf(c: TContract) {
  const sent = auditOf(c).find((a) => a.kind === 'SENT');
  const creatorName = sent?.creatorName ?? c.creator.displayName;
  const businessName = sent ? (sent.businessName ?? null) : (c.creator.studio?.businessName ?? null);
  return {
    creatorName,
    businessName,
    from: businessName || creatorName,
    clientName: sent?.clientName ?? c.client.name,
    clientCompany: sent ? (sent.clientCompany ?? null) : c.client.company,
    clientEmail: sent?.clientEmail ?? c.client.email,
  };
}
export const timeZoneOf = (c: TContract) => c.creator.studio?.timeZone ?? 'America/New_York';

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

// ----- what both sides sign -----

const LETTERS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
/** MK-XXXX-XXXX, always the same for one contract, and it does not show the id. */
export function documentNumber(c: { id: string }): string {
  const code = [...createHash('sha256').update(`contract:${c.id}`).digest().subarray(0, 8)].map((b) => LETTERS[b % 32]).join('');
  return `MK-${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Null for an own PDF, a draft, and what was sent before contracts had a document. */
export const documentOf = (c: TContract) => c.document as unknown as TDocument | null;

export type TCreatorSignature = { name: string; at: string; consent: string };
/** Null before sending, and for contracts sent before the creator signed too. */
export function creatorSignatureOf(c: { audit: unknown }): (TCreatorSignature & TSigner & { fileHash?: string }) | null {
  const sent = auditOf(c).find((a) => a.kind === 'SENT');
  if (!sent?.signerName) return null;
  return { name: sent.signerName, at: sent.at, consent: sent.consent ?? '', ip: sent.ip ?? '', device: sent.device ?? '', fileHash: sent.fileHash };
}

/** The text whose hash both sides sign: the contract with its filled values, or the fingerprint of the own PDF, and the creator's signature. */
export function textToSign(c: { id: string; title: string }, content: { document: TDocument } | { fileHash: string }, s: TCreatorSignature): string {
  const body = 'document' in content
    ? documentText(content.document)
    : `${c.title}\n\nCreated with Makora Studio. Document ${documentNumber(c)}\n\nPDF file, SHA-256: ${content.fileHash}`;
  return `${body}\n\nSigned by Creator: ${s.name}\nDate and time: ${s.at}\n${s.consent}`;
}

/** False when anything both sides sign is no longer what was sent. */
export function isIntact(c: TContract): boolean {
  const s = creatorSignatureOf(c);
  if (!s) return !c.document;
  const document = documentOf(c);
  const content = document ? { document } : s.fileHash ? { fileHash: s.fileHash } : null;
  return !!content && textToSign(c, content, s) === c.bodyText && sha256(c.bodyText) === c.bodyHash;
}

export const consentOf = (c: TContract) =>
  c.consentText ?? creatorSignatureOf(c)?.consent ?? (c.status === 'DRAFT' ? CONSENT_TEXT : OLD_CONSENT_TEXT);
export const asksPortfolio = (c: TContract) => !!c.document && hasPortfolioClause(c.templateKey);
/** The client's choice. Null until signed, and when the contract does not ask. */
export function noPortfolioOf(c: TContract): boolean | null {
  const signed = asksPortfolio(c) ? auditOf(c).find((a) => a.kind === 'SIGNED') : undefined;
  return signed ? !!signed.noPortfolio : null;
}

const WHAT: Partial<Record<TAudit['kind'], string>> = { SENT: 'Sent', RESENT: 'Sent again', VIEWED: 'Opened', SIGNED: 'Signed' };
const utc = (iso: string) => `${iso.slice(0, 19).replace('T', ' ')} UTC`;
export const historyOf = (c: TContract) => auditOf(c).flatMap((a) => (WHAT[a.kind] ? [{ what: WHAT[a.kind] as string, at: utc(a.at) }] : []));

/** For the signature part of the PDF. */
export function signaturesOf(c: TContract): TSignatures {
  const { creatorName, clientName, clientCompany } = partiesOf(c);
  return {
    number: documentNumber(c),
    creatorName,
    clientName,
    clientCompany,
    timeZone: timeZoneOf(c),
    consent: consentOf(c),
    hash: c.bodyHash,
    creator: creatorSignatureOf(c),
    client: c.status === 'SIGNED' && c.decidedAt
      ? { name: c.signerName ?? '', at: c.decidedAt.toISOString(), ip: c.signerIp ?? '', device: c.signerAgent ?? '' } : null,
    noPortfolio: noPortfolioOf(c),
    events: historyOf(c),
  };
}

/** The hash of the PDF the creator uploaded. Before the creator signed too, it was the hash of the contract. */
export const fileHashOf = (c: TContract) => (c.templateKey === OWN_PDF ? (creatorSignatureOf(c)?.fileHash ?? c.bodyHash) : null);

/** Our own copy of the PDF that was sent. The hash is in the name, so a later upload cannot replace it. */
export const sentKey = (c: { creatorId: string; id: string }, hash: string) => `${studioKeyPrefix(c.creatorId)}contracts/${c.id}/sent-${hash}.pdf`;
export const signedKeyFor = (c: { creatorId: string; id: string }) => `${studioKeyPrefix(c.creatorId)}contracts/${c.id}/signed.pdf`;
export const copyKeyFor = (c: { creatorId: string; id: string }) => `${studioKeyPrefix(c.creatorId)}contracts/${c.id}/copy.pdf`;

/** SENT after the last day counts as expired, also before the job has written it. */
export const statusNow = (c: { status: StudioContractStatus; expiresAt: Date | null }, now = new Date()): StudioContractStatus =>
  c.status === 'SENT' && c.expiresAt && c.expiresAt <= now ? 'EXPIRED' : c.status;

const CLOSED: Record<Exclude<StudioContractStatus, 'SENT'>, [string, string]> = {
  DRAFT: ['This contract has not been sent yet.', 'STUDIO_CONTRACT_DRAFT'],
  SIGNED: ['This contract is already signed.', 'STUDIO_CONTRACT_SIGNED'],
  DECLINED: ['This contract was declined.', 'STUDIO_CONTRACT_DECLINED'],
  EXPIRED: ['The time to sign this contract has passed.', 'STUDIO_CONTRACT_EXPIRED'],
  VOID: ['This contract was cancelled.', 'STUDIO_CONTRACT_VOID'],
};
export function assertOpen(c: { status: StudioContractStatus; expiresAt: Date | null }, now = new Date()) {
  const s = statusNow(c, now);
  if (s !== 'SENT') throw codedError(httpStatus.CONFLICT, CLOSED[s][0], CLOSED[s][1]);
}

export const contractNotFound = () => notFound('Contract');

type Tx = Prisma.TransactionClient;
/** One change of a contract at a time: locks the row, then reads it again. */
export const withContract = <T>(id: string, fn: (tx: Tx, c: TContract) => Promise<T>): Promise<T> =>
  prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS "ok" FROM "studio_contracts" WHERE "id" = ${id} FOR UPDATE`;
    const c = await tx.studioContract.findUnique({ where: { id }, include: INCLUDE });
    if (!c) throw contractNotFound();
    return fn(tx, c);
  });
