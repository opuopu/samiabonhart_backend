import httpStatus from 'http-status';
import { codedError } from '../../errors/AppError';
import { apiPublicUrl } from '../../lib/apiPublicUrl';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { tell } from '../../lib/tell';
import { readStoredObject } from '../Upload/upload.service';
import { linkState } from './studio.rules';
import { putStudioObject } from './studio.storage';
import { mailSignedCopy } from './studioContract.mail';
import { contractPdf, ownPdfSigned } from './studioContract.brandPdf';
import { signedPdf } from './studioContract.pdf';
import {
  asksPortfolio, assertOpen, auditOf, consentOf, contractNotFound, creatorSignatureOf, documentOf, fileHashOf, historyOf, INCLUDE, isIntact, noPortfolioOf,
  partiesOf, sentKey, sha256, signaturesOf, signedKeyFor, statusNow, TContract, timeZoneOf, TSigner, withContract, withEntry,
} from './studioContract.shared';
import { CONSENT_SHORT, OWN_PDF } from './studioContract.templates';

// The client's side: open the link, sign or decline. The token is the only key, so nothing here needs a login.
// Nothing here checks the creator's plan or STUDIO_ENABLED: what was sent can still be opened and signed.

const MAX_SIGNED_BYTES = 20 * 1024 * 1024;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

async function byToken(token: string): Promise<TContract> {
  const c = TOKEN.test(token) ? await prisma.studioContract.findUnique({ where: { publicToken: token }, include: INCLUDE }) : null;
  if (!c || linkState(c.creator) === 'GONE') throw contractNotFound();
  return c;
}

function publicView(c: TContract) {
  const status = statusNow(c);
  const { creatorName, businessName, clientName } = partiesOf(c);
  const readable = status === 'SENT' || status === 'SIGNED';
  const creator = readable ? creatorSignatureOf(c) : null;
  return {
    creatorName,
    businessName,
    timeZone: timeZoneOf(c),
    title: c.title,
    status,
    /** False while Makora has suspended the creator. */
    canSign: status === 'SENT' && linkState(c.creator) === 'OPEN',
    clientName,
    document: readable ? documentOf(c) : null,
    bodyText: readable && c.templateKey !== OWN_PDF ? c.bodyText : null,
    /** Through our own address: a storage link would show internal ids. */
    pdfUrl: readable && c.templateKey === OWN_PDF ? `${apiPublicUrl()}/api/v1/public/studio/contract/${c.publicToken}/pdf` : null,
    hash: readable ? c.bodyHash : null,
    consentText: consentOf(c),
    consentShort: CONSENT_SHORT,
    creatorSignerName: creator?.name ?? null,
    creatorSignedAt: creator?.at ?? null,
    asksPortfolio: asksPortfolio(c),
    noPortfolio: noPortfolioOf(c),
    expiresAt: c.expiresAt,
    decidedAt: c.decidedAt,
    signerName: status === 'SIGNED' ? c.signerName : null,
  };
}

async function open(token: string) {
  const c = await byToken(token);
  if (statusNow(c) === 'SENT' && !c.viewedAt) {
    await withContract(c.id, async (tx, fresh) => {
      if (fresh.viewedAt || fresh.status !== 'SENT') return;
      const now = new Date();
      await tx.studioContract.updateMany({
        where: { id: c.id, viewedAt: null }, data: { viewedAt: now, audit: withEntry(fresh, { kind: 'VIEWED', at: now.toISOString() }) },
      });
    });
  }
  return publicView(c);
}

async function sign(token: string, input: { fullName: string; hash: string; noPortfolio?: boolean }, signer: TSigner) {
  const { id } = await byToken(token);
  const c = await withContract(id, async (tx, fresh) => {
    const now = new Date();
    assertOpen(fresh, now);
    if (linkState(fresh.creator) !== 'OPEN') {
      throw codedError(httpStatus.CONFLICT, 'This contract cannot be signed right now. Please try again later.', 'STUDIO_CREATOR_PAUSED');
    }
    if (!fresh.bodyHash || input.hash !== fresh.bodyHash || !isIntact(fresh)) {
      throw codedError(httpStatus.CONFLICT, 'This is not the contract that was sent to you. Please reload the page and read it again.', 'STUDIO_CONTRACT_CHANGED');
    }
    const data = {
      status: 'SIGNED' as const, decidedAt: now, signerName: input.fullName, signerIp: signer.ip, signerAgent: signer.device, consentText: consentOf(fresh),
    };
    const audit = withEntry(fresh, {
      kind: 'SIGNED', at: now.toISOString(), ip: signer.ip, device: signer.device, hash: input.hash,
      ...(asksPortfolio(fresh) ? { noPortfolio: !!input.noPortfolio } : {}),
    });
    const done = await tx.studioContract.updateMany({
      where: { id, status: 'SENT', bodyHash: input.hash, expiresAt: { gt: now } },
      data: { ...data, audit },
    });
    if (done.count === 0) throw codedError(httpStatus.CONFLICT, 'This contract is already signed.', 'STUDIO_CONTRACT_SIGNED');
    return { ...fresh, ...data, audit: audit as TContract['audit'] };
  });
  // The signature is saved. The PDF and the emails follow; what fails is tried again by the job.
  void deliverSigned(id).catch((err) => logger.error({ err, contractId: id }, 'signed contract not delivered yet'));
  tell(c.creator.userId, 'studio.contract_signed', { contractId: id }, 'Contract signed', `${partiesOf(c).clientName} signed ${c.title}.`, { email: false });
  return publicView(c);
}

async function decline(token: string, signer: TSigner) {
  const { id } = await byToken(token);
  const c = await withContract(id, async (tx, fresh) => {
    const now = new Date();
    assertOpen(fresh, now);
    const data = { status: 'DECLINED' as const, decidedAt: now };
    const entry = { kind: 'DECLINED' as const, at: now.toISOString(), ip: signer.ip, device: signer.device };
    const done = await tx.studioContract.updateMany({ where: { id, status: 'SENT' }, data: { ...data, audit: withEntry(fresh, entry) } });
    if (done.count === 0) throw codedError(httpStatus.CONFLICT, 'This contract is no longer open.', 'STUDIO_CONTRACT_CLOSED');
    return { ...fresh, ...data };
  });
  tell(c.creator.userId, 'studio.contract_declined', { contractId: id }, 'Contract declined', `${partiesOf(c).clientName} declined ${c.title}.`);
  return publicView(c);
}

async function sentPdf(c: TContract): Promise<Buffer> {
  const hash = fileHashOf(c);
  const stored = hash ? await readStoredObject(sentKey(c, hash), MAX_SIGNED_BYTES) : null;
  if (!stored) throw new Error('Sent contract PDF not found');
  if (sha256(stored.bytes) !== hash) throw new Error('Sent contract PDF does not match its hash');
  return stored.bytes;
}

/** The file the client may open with the link: the uploaded PDF before signing, or the signed copy of any contract. */
async function file(token: string): Promise<Buffer> {
  const c = await byToken(token);
  const status = statusNow(c);
  if (status !== 'SIGNED' && !(status === 'SENT' && c.templateKey === OWN_PDF)) throw contractNotFound();
  try {
    return status === 'SIGNED' ? (await ensureSignedPdf(c)).bytes : await sentPdf(c);
  } catch (err) {
    logger.error({ err, contractId: c.id }, 'public contract PDF not ready');
    throw codedError(httpStatus.SERVICE_UNAVAILABLE, 'The PDF is not ready. Please try again in a few minutes.', 'STUDIO_FILE_UNAVAILABLE');
  }
}

/** Contracts sent before the creator signed too keep the plain PDF they were sent with. */
async function makeSignedPdf(c: TContract, decidedAt: Date): Promise<Buffer> {
  if (!isIntact(c)) throw new Error('Signed contract does not match its hash');
  const own = c.templateKey === OWN_PDF ? await sentPdf(c) : null;
  if (creatorSignatureOf(c)) {
    const document = documentOf(c);
    return own ? ownPdfSigned(own, c.title, signaturesOf(c)) : contractPdf(document as NonNullable<typeof document>, signaturesOf(c));
  }
  const { from, clientName } = partiesOf(c);
  return signedPdf(own ? { pdf: own } : { text: c.bodyText }, {
    title: c.title,
    creatorName: from,
    clientName,
    signerName: c.signerName ?? '',
    signedAt: decidedAt.toISOString(),
    ip: c.signerIp ?? '',
    device: c.signerAgent ?? '',
    consent: c.consentText ?? '',
    sha256: c.bodyHash ?? '',
    events: historyOf(c),
  });
}

/** The stored signed PDF. Made on first use, and again when it is missing. Throws when that is not possible now. */
export async function ensureSignedPdf(c: TContract): Promise<{ key: string; bytes: Buffer }> {
  if (c.signedKey) {
    const stored = await readStoredObject(c.signedKey, MAX_SIGNED_BYTES).catch(() => null);
    if (stored) return { key: c.signedKey, bytes: stored.bytes };
  }
  if (c.status !== 'SIGNED' || !c.decidedAt || !c.bodyHash) throw new Error('Contract is not signed');
  const bytes = await makeSignedPdf(c, c.decidedAt);
  const key = signedKeyFor(c);
  await putStudioObject(key, bytes, 'application/pdf');
  await prisma.studioContract.updateMany({ where: { id: c.id, status: 'SIGNED' }, data: { signedKey: key } });
  return { key, bytes };
}

/** Make the signed PDF and email it to both sides. Who already got it is kept, so a retry never mails twice. */
export async function deliverSigned(id: string): Promise<boolean> {
  const c = await prisma.studioContract.findUnique({ where: { id }, include: INCLUDE });
  if (!c || c.status !== 'SIGNED' || c.signedMailAt) return false;
  const { bytes } = await ensureSignedPdf(c);
  const got = new Set(auditOf(c).map((a) => a.kind));
  if (c.creator.user.deletedAt) got.add('MAILED_CREATOR');
  for (const [side, kind] of [['client', 'MAILED_CLIENT'], ['creator', 'MAILED_CREATOR']] as const) {
    if (got.has(kind) || !(await mailSignedCopy(c, side, bytes))) continue;
    got.add(kind);
    await withContract(id, (tx, fresh) =>
      tx.studioContract.updateMany({ where: { id }, data: { audit: withEntry(fresh, { kind, at: new Date().toISOString() }) } }));
  }
  if (!got.has('MAILED_CLIENT') || !got.has('MAILED_CREATOR')) return false;
  await prisma.studioContract.updateMany({ where: { id, signedMailAt: null }, data: { signedMailAt: new Date() } });
  return true;
}

export const StudioContractSign = { open, sign, decline, file };
