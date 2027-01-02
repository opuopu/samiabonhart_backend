import { Buffer } from 'buffer';
import { Readable } from 'stream';
import { isScannerConfigured, pingScanner, scanStream, TScanAnswer } from '../../lib/clamd';
import { logger } from '../../lib/logger';
import { prisma } from '../../lib/prisma';
import { emitToRoom, threadRoom } from '../../realtime/io';
import { MAX_SIZE_BYTES } from '../Upload/upload.constant';
import { readStoredObject } from '../Upload/upload.service';
import { removeQuietly, WITH_FILES, withFiles } from './attachment.out';

// Virus scan of PDF files. Most are done while the message is sent; the others wait as CHECKING and the job goes on.

const MINUTE = 60_000;
/** Longer than one scan can take, so two servers never scan the same file at once. */
const CLAIM_MS = 15 * MINUTE;
const RETRY_MAX_MS = 60 * MINUTE;
const MAX_PER_RUN = 100;
/** So many failures in one run mean the scanner has gone away. */
const MAX_FAILED = 3;
/** The sender waits no longer than this. */
const WHILE_SENDING = { connectMs: 2_000, idleMs: 5_000, totalMs: 6_000 };

/** The state a new PDF starts with. Without a scanner only a local machine goes on, as with Studio files. */
export async function firstScan(bytes: Buffer): Promise<'READY' | 'CHECKING' | 'INFECTED'> {
  if (!isScannerConfigured()) {
    if (process.env.NODE_ENV !== 'production') return 'READY';
    logger.error('CLAMAV_HOST is not set: this PDF waits and cannot be opened');
    return 'CHECKING';
  }
  try {
    const { result } = await scanStream(Readable.from([bytes]), bytes.length, WHILE_SENDING);
    if (result === 'CLEAN') return 'READY';
    return result === 'INFECTED' ? 'INFECTED' : 'CHECKING';
  } catch (err) {
    logger.warn({ err }, 'PDF not scanned while it was sent, it waits');
    return 'CHECKING';
  }
}

/** Shows a changed file in a chat that is open. */
export async function tellChat(messageId: string | null): Promise<void> {
  if (!messageId) return;
  const m = await prisma.message.findUnique({ where: { id: messageId }, include: WITH_FILES });
  if (!m || m.blocked) return;
  emitToRoom(threadRoom(m.bookingId ?? `c:${m.conversationId}`), 'message:updated', await withFiles(m));
}

const due = (now: Date) => ({ status: 'CHECKING' as const, OR: [{ scanNextAt: null }, { scanNextAt: { lte: now } }] });

/** True when the file has its answer. */
async function scanOne(id: string, now: Date): Promise<boolean> {
  const claim = await prisma.attachment.updateMany({
    where: { id, ...due(now) }, data: { scanNextAt: new Date(now.getTime() + CLAIM_MS), scanTries: { increment: 1 } },
  });
  const a = claim.count ? await prisma.attachment.findUnique({ where: { id } }) : null;
  if (!a) return true;
  let answer: TScanAnswer;
  try {
    const file = await readStoredObject(a.storageKey, MAX_SIZE_BYTES.attachment);
    if (!file) throw new Error('Storage gave no file');
    answer = await scanStream(Readable.from([file.bytes]), file.bytes.length);
    if (answer.result === 'TOO_LARGE') throw new Error('Over the limits of the virus scanner. Raise StreamMaxLength, MaxFileSize and MaxScanSize in clamd.conf');
  } catch (err) {
    logger.warn({ err, attachmentId: id, tries: a.scanTries }, 'attachment not scanned, it waits');
    const wait = Math.min(RETRY_MAX_MS, 2 ** Math.min(a.scanTries, 10) * MINUTE);
    await prisma.attachment.updateMany({ where: { id, status: 'CHECKING' }, data: { scanNextAt: new Date(now.getTime() + wait) } });
    return false;
  }
  const infected = answer.result === 'INFECTED';
  const done = await prisma.attachment.updateMany({ where: { id, status: 'CHECKING' }, data: { status: infected ? 'REMOVED' : 'READY', scanNextAt: null } });
  if (!done.count) return true;
  if (infected) {
    logger.warn({ attachmentId: id, ownerId: a.ownerId }, 'infected attachment removed');
    await removeQuietly([a.storageKey]);
  }
  await tellChat(a.messageId);
  return true;
}

/** Scan the files that wait. */
export async function runAttachmentScans(now = new Date()): Promise<number> {
  if (!isScannerConfigured() || !process.env.S3_BUCKET) return 0;
  const next = () => prisma.attachment.findFirst({ where: due(now), orderBy: { createdAt: 'asc' }, select: { id: true } });
  let file = await next();
  if (!file) return 0;
  try {
    await pingScanner();
  } catch (err) {
    logger.error({ err }, 'virus scanner is down: attachments wait');
    return 0;
  }
  let done = 0;
  let failed = 0;
  for (let i = 0; file && i < MAX_PER_RUN && failed < MAX_FAILED; i++) {
    if (await scanOne(file.id, now)) done++;
    else failed++;
    file = await next();
  }
  return done;
}
