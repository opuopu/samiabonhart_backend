import { Buffer } from 'buffer';
import { randomUUID } from 'crypto';
import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { UnreadableImageError } from '../../lib/previewImage';
import { prisma } from '../../lib/prisma';
import { moderateUploads } from '../Moderation/moderation.service';
import { STUDIO_FILE_TYPES } from '../Studio/studio.fileTypes';
import { MAX_SIZE_BYTES, PRIVATE_PURPOSE } from '../Upload/upload.constant';
import { publicUrlFor, putStoredObject, readStoredObject, userKeyPrefix } from '../Upload/upload.service';
import { makeAttachmentImage } from './attachment.image';
import { fileName, TAttachmentKind } from './attachment.name';
import { removeQuietly } from './attachment.out';
import { pdfProblem } from './attachment.pdf';
import { assertPdfOn } from './attachment.pdfOn';
import { firstScan } from './attachment.scan';
import type { TSentFile } from './attachment.validation';

// Files sent in a chat, with a help ticket or with a report. The upload is only raw material: it is read, checked by its
// bytes and stored again under a new key, then deleted. So a link to the upload can never change what others open.

type TPurpose = (typeof PRIVATE_PURPOSE)[number];

const bad = (message: string) => new AppError(httpStatus.BAD_REQUEST, message);
const USED = 'This file was already sent. Choose it again to send it once more.';
const PDF_ERRORS = {
  LOCKED: 'This PDF is locked with a password. Remove the password and send it again.',
  ACTIVE: 'This PDF has scripts or other files inside, so it cannot be sent. Save it as a plain PDF and try again.',
  UNREADABLE: 'We cannot open this PDF. Save it again as a PDF and try once more.',
};
const UPLOAD_NAME = /^[0-9a-f-]{36}\.(?:jpg|png|webp|heic|pdf)$/;

const fits = (bytes: Buffer, ...types: string[]) => types.some((t) => STUDIO_FILE_TYPES[t].fits(bytes));

/** By content. The type the phone sent and the ending of the key do not count. */
function kindOf(bytes: Buffer, purpose: TPurpose): TAttachmentKind {
  if (fits(bytes, 'image/jpeg', 'image/png', 'image/webp', 'image/heic')) return 'image';
  if (fits(bytes, 'application/pdf')) return 'pdf';
  if (purpose === 'chat' && fits(bytes, 'video/mp4', 'video/quicktime')) throw bad('Videos cannot be sent in a chat. Send finished work with Deliver files.');
  throw bad('Only photos and PDF files can be sent.');
}

async function readUpload(key: string): Promise<Buffer> {
  try {
    const file = await readStoredObject(key, MAX_SIZE_BYTES.attachment);
    if (!file) throw bad(`This file is too large (max ${MAX_SIZE_BYTES.attachment / 1024 / 1024} MB).`);
    if (!file.bytes.length) throw bad('This file is empty. Choose it again.');
    return file.bytes;
  } catch (err) {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) throw bad('The file did not arrive. Choose it again.');
    throw err;
  }
}

async function makeImage(bytes: Buffer) {
  try {
    return await makeAttachmentImage(bytes);
  } catch (err) {
    if (err instanceof UnreadableImageError) throw bad('We cannot open this photo. Send it as a JPG or PNG.');
    logger.error({ err }, 'attachment photo not made');
    throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Photos cannot be sent right now. Try again in a minute.');
  }
}

async function checkPdf(bytes: Buffer): Promise<'READY' | 'CHECKING'> {
  assertPdfOn(); // also for a PDF that was uploaded as a photo
  const problem = pdfProblem(bytes);
  if (problem) throw bad(PDF_ERRORS[problem]);
  const scan = await firstScan(bytes);
  if (scan === 'INFECTED') throw bad('This PDF contains a virus, so it was not sent. Check the device it came from.');
  return scan;
}

async function prepare(ownerId: string, purpose: TPurpose, file: TSentFile, position: number) {
  const upload = await readUpload(file.key);
  const kind = kindOf(upload, purpose);
  const image = kind === 'image' ? await makeImage(upload) : null;
  const status = image ? ('READY' as const) : await checkPdf(upload);
  const bytes = image?.bytes ?? upload;
  const id = randomUUID();
  const storageKey = `${userKeyPrefix(ownerId)}attachments/${id}.${image ? 'jpg' : 'pdf'}`;
  await putStoredObject(storageKey, bytes, image ? 'image/jpeg' : 'application/pdf');
  return {
    id, ownerId, kind, status, name: fileName(file.name ?? '', kind), sizeBytes: bytes.length,
    width: image?.width ?? null, height: image?.height ?? null, position, sourceKey: file.key, storageKey,
  };
}

export type TNewAttachment = Awaited<ReturnType<typeof prepare>>;

async function assertOwnUnused(ownerId: string, purpose: TPurpose, keys: string[]) {
  const folder = `${userKeyPrefix(ownerId)}${purpose}/`;
  if (keys.some((k) => !k.startsWith(folder) || !UPLOAD_NAME.test(k.slice(folder.length)))) throw bad('This file is not one of your uploads. Choose it again.');
  if (new Set(keys).size !== keys.length || (await prisma.attachment.count({ where: { sourceKey: { in: keys } } }))) throw bad(USED);
}

/**
 * Checks and stores the files, then calls `save` with their rows. When anything fails nothing is kept and the uploads
 * stay, so the person can try again. Rights must be checked before.
 */
export async function saveWithFiles<T>(ownerId: string, purpose: TPurpose, files: TSentFile[], save: (rows: TNewAttachment[]) => Promise<T>): Promise<T> {
  if (!files.length) return save([]);
  if (!process.env.S3_BUCKET) throw new AppError(httpStatus.SERVICE_UNAVAILABLE, 'Files cannot be sent right now. Try again later.');
  const keys = files.map((f) => f.key);
  await assertOwnUnused(ownerId, purpose, keys);
  const rows: TNewAttachment[] = [];
  let saved: T;
  try {
    for (const [i, file] of files.entries()) rows.push(await prepare(ownerId, purpose, file, i));
    saved = await save(rows);
  } catch (err) {
    await removeQuietly(rows.map((r) => r.storageKey));
    // The same upload sent twice at the same moment: the table lets one through.
    if ((err as { code?: string }).code === 'P2002') throw bad(USED);
    throw err;
  }
  await removeQuietly(keys);
  // Proof for the team is not screened; photos for another member are, like portfolio photos.
  if (purpose === 'chat') moderateUploads(ownerId, rows.filter((r) => r.kind === 'image').map((r) => publicUrlFor(r.storageKey)), 'chat');
  return saved;
}
