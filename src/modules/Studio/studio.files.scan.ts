import { Prisma, StudioFileStatus } from '../../../generated/prisma/client';
import { isScannerConfigured, pingScanner, scanStream, TScanAnswer } from '../../lib/clamd';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { prisma } from '../../lib/prisma';
import { openObject, removeObjects } from './studio.files.storage';
import { OWN_PDF } from './studioContract.templates';

// Virus scan of Studio files. UPLOADING -> SCANNING -> READY or REJECTED. Only a clean answer makes a file READY.

const MINUTE = 60_000;
/** Longer than one scan can take, so two servers never scan the same file at once. */
const CLAIM_MS = 15 * MINUTE;
const RETRY_MAX_MS = 60 * MINUTE;
/** The app waits this long for the answer after an upload. */
const ANSWER_WAIT_MS = 8_000;
/** Scans started by uploads on this server. More than this wait for the job. */
const MAX_AT_ONCE = 2;
/** So many failures in one run mean the scanner has gone away: the other files keep their turn. */
const MAX_FAILED = 3;
/** One run of the job ends after this time; the next run goes on. */
const RUN_MS = 10 * MINUTE;

/** The state of a file that passed the type and size check. Without a scanner only a local machine goes on. */
export function scannedStatus(fileId: string): 'SCANNING' | 'READY' {
  if (isScannerConfigured()) return 'SCANNING';
  if (process.env.NODE_ENV === 'production') {
    logger.error({ fileId }, 'CLAMAV_HOST is not set: this Studio file waits and cannot be used');
    return 'SCANNING';
  }
  logger.warn({ fileId }, 'CLAMAV_HOST is not set: this Studio file was not scanned for viruses (allowed outside production only)');
  return 'READY';
}

/** The result when it comes in time, else null. The scan itself goes on. */
export async function scanWithin(scan: Promise<StudioFileStatus | null>, ms = ANSWER_WAIT_MS): Promise<StudioFileStatus | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
  try {
    return await Promise.race([scan, late]);
  } finally {
    clearTimeout(timer);
  }
}

let running = 0;

/** Scan right after an upload. Never throws: what does not work now is done by the job. */
export async function scanFile(id: string): Promise<StudioFileStatus | null> {
  if (!isScannerConfigured() || running >= MAX_AT_ONCE) return null;
  running++;
  try {
    return await scanOne(id);
  } catch (err) {
    logger.error({ err, fileId: id }, 'studio file scan failed');
    return null;
  } finally {
    running--;
  }
}

const due = (now: Date) => ({ status: 'SCANNING', deletedAt: null, OR: [{ scanNextAt: null }, { scanNextAt: { lte: now } }] }) satisfies Prisma.StudioFileWhereInput;

async function scanOne(id: string): Promise<StudioFileStatus | null> {
  const now = new Date();
  const claimed = await prisma.studioFile.updateMany({ where: { id, ...due(now) }, data: { scanNextAt: new Date(now.getTime() + CLAIM_MS), scanTries: { increment: 1 } } });
  if (!claimed.count) return null;
  const file = await prisma.studioFile.findUnique({ where: { id } });
  if (!file) return null;

  let answer: TScanAnswer;
  try {
    answer = await scanStream(await openObject(file.storageKey), file.sizeBytes);
  } catch (err) {
    logger.warn({ err, fileId: id, tries: file.scanTries }, 'studio file not scanned, it waits. If this stays so for large files only, check StreamMaxLength in clamd.conf');
    await retryLater(id, Math.min(RETRY_MAX_MS, 2 ** Math.min(file.scanTries - 1, 10) * MINUTE));
    return 'SCANNING';
  }
  if (answer.result === 'TOO_LARGE') {
    logger.error({ fileId: id, sizeBytes: file.sizeBytes }, 'studio file is over the limits of the virus scanner, it waits. Raise StreamMaxLength, MaxFileSize and MaxScanSize in clamd.conf');
    await retryLater(id, RETRY_MAX_MS);
    return 'SCANNING';
  }
  return answer.result === 'INFECTED' ? refuse(file, answer.virus) : accept(file);
}

const retryLater = (id: string, ms: number) => prisma.studioFile.updateMany({ where: { id, status: 'SCANNING' }, data: { scanNextAt: new Date(Date.now() + ms) } });

type TFile = Prisma.StudioFileGetPayload<object>;

async function accept({ id, rescan }: TFile): Promise<StudioFileStatus | null> {
  const mine = { id, status: 'SCANNING', deletedAt: null } satisfies Prisma.StudioFileWhereInput;
  const [done] = await prisma.$transaction([
    prisma.studioFile.updateMany({ where: mine, data: { status: 'READY', scannedAt: new Date(), scanNextAt: null, rescan: false } }),
    // Sent while the scan was running: what the client got does not change any more.
    ...(rescan ? [] : [
      prisma.studioFile.updateMany({ where: { id, invoice: { status: { not: 'DRAFT' } } }, data: { invoiceId: null } }),
      prisma.studioFile.updateMany({ where: { id, contract: { status: { not: 'DRAFT' } } }, data: { contractId: null } }),
    ]),
  ]);
  return done.count ? 'READY' : null;
}

/** Not usable first, then out of storage. When storage fails, the clean-up job removes the file later. */
async function refuse(file: TFile, virus: string): Promise<StudioFileStatus | null> {
  const { id, creatorId, storageKey, name } = file;
  const [done] = await prisma.$transaction([
    prisma.studioFile.updateMany({ where: { id, status: 'SCANNING' }, data: { status: 'REJECTED', scanNextAt: null, deletedAt: new Date() } }),
    prisma.studioProfile.updateMany({ where: { creatorId, logoFileId: id }, data: { logoFileId: null } }),
  ]);
  if (!done.count) return null;
  logger.warn({ fileId: id, creatorId, virus }, 'infected studio file removed');
  await removeObjects([storageKey]).catch((err) => logger.warn({ err, fileId: id }, 'infected studio file not removed from storage yet'));
  try {
    if (file.rescan) await reportSentCopies(file);
    const creator = await prisma.creatorProfile.findUnique({ where: { id: creatorId }, select: { userId: true } });
    if (creator) {
      await notify(creator.userId, 'studio.file_infected', { fileId: id, name }, {
        title: 'We removed a file with a virus',
        body: `"${name}" contains a virus, so we removed it. Check the device it came from and upload a clean copy.`,
      });
    }
  } catch (err) {
    logger.warn({ err, fileId: id }, 'infected studio file: notice not sent');
  }
  return 'REJECTED';
}

/** A contract sent before there was a scanner holds its own copy of the PDF. It is a record, so a person decides about it. */
async function reportSentCopies({ id, creatorId }: TFile) {
  const sent = await prisma.studioContract.findMany({
    where: { creatorId, templateKey: OWN_PDF, status: { not: 'DRAFT' }, fields: { path: ['fileId'], equals: id } }, select: { id: true },
  });
  if (sent.length) logger.error({ fileId: id, contractIds: sent.map((c) => c.id) }, 'infected PDF was already sent as a contract: its stored copy needs a decision');
}

/** Files that wait, small ones first. Files that were READY without a scan cannot be used until they are scanned too. */
export async function scanWaitingFiles(): Promise<number> {
  if (!isScannerConfigured() || !process.env.S3_BUCKET) return 0;
  await prisma.studioFile.updateMany({ where: { status: 'READY', scannedAt: null, deletedAt: null }, data: { status: 'SCANNING', rescan: true, scanNextAt: null, scanTries: 0 } });
  const waiting = await prisma.studioFile.findFirst({ where: due(new Date()), select: { id: true } });
  if (!waiting) return 0;
  try {
    await pingScanner();
  } catch (err) {
    logger.error({ err }, 'virus scanner is down: Studio files wait');
    return 0;
  }
  const until = Date.now() + RUN_MS;
  let done = 0;
  let failed = 0;
  while (Date.now() < until && failed < MAX_FAILED) {
    const next = await prisma.studioFile.findFirst({ where: due(new Date()), orderBy: [{ sizeBytes: 'asc' }, { id: 'asc' }], select: { id: true } });
    if (!next) break;
    const result = await scanOne(next.id);
    if (result === 'READY' || result === 'REJECTED') done++;
    else if (result === 'SCANNING') failed++;
  }
  return done;
}
