import { createHash } from 'crypto';
import httpStatus from 'http-status';
import { Prisma, StudioContractStatus } from '../../../generated/prisma/client';
import { codedError } from '../../errors/AppError';
import { prisma } from '../../lib/prisma';
import { notFound } from './studio.rules';
import { studioKeyPrefix } from './studio.storage';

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

/** Kept with the contract and never sent out as it is. SENT holds who it was from and to at that moment. */
export type TAudit = {
  kind: 'SENT' | 'RESENT' | 'VIEWED' | 'SIGNED' | 'DECLINED' | 'EXPIRED' | 'VOID' | 'MAILED_CLIENT' | 'MAILED_CREATOR';
  at: string; ip?: string; device?: string; hash?: string;
  clientEmail?: string; clientName?: string; creatorName?: string; businessName?: string | null;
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
    clientEmail: sent?.clientEmail ?? c.client.email,
  };
}
export const timeZoneOf = (c: TContract) => c.creator.studio?.timeZone ?? 'America/New_York';

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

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
