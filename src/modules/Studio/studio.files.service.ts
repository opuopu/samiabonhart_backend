import { randomUUID } from 'crypto';
import httpStatus from 'http-status';
import type { Prisma, StudioFile } from '../../../generated/prisma/client';
import AppError, { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { scanFile, scannedStatus, scanWithin } from './studio.files.scan';
import { abortParts, downloadLink, inspectObject, joinParts, partLink, removeObjects, startParts, storedParts, uploadLink } from './studio.files.storage';
import { cleanFileName, STUDIO_FILE_TYPES, STUDIO_FILE_URL_SECONDS, STUDIO_PART_BYTES, STUDIO_PART_URL_SECONDS } from './studio.fileTypes';
import { lockCreator, notFound, ownClient, ownProject, StudioTx } from './studio.rules';
import { studioKeyPrefix } from './studio.storage';
import { TFilePresign } from './studio.validation';

const toRow = (f: StudioFile) => ({
  id: f.id, status: f.status, name: f.name, mime: f.mime, sizeBytes: f.sizeBytes, clientId: f.clientId, projectId: f.projectId,
  invoiceId: f.invoiceId, contractId: f.contractId, createdAt: f.createdAt,
});

/** Deleted files no longer count; an upload that has started does. */
export async function storageUse(creatorId: string, db: StudioTx | typeof prisma = prisma) {
  const [row] = await db.$queryRaw<{ used: number }[]>`
    SELECT COALESCE(SUM("sizeBytes"), 0)::float8 AS "used" FROM "studio_files" WHERE "creatorId" = ${creatorId} AND "deletedAt" IS NULL`;
  return { usedBytes: Number(row.used), limitBytes: Math.round((await ruleNumber('STUDIO_STORAGE_GB')) * 1024 ** 3) };
}

export const stillScanning = (message = 'This file is still being checked for viruses. Try again in a minute.') => codedError(httpStatus.CONFLICT, message, 'STUDIO_FILE_SCANNING');

/** A file that may be used: its own creator's, checked and scanned. */
export async function usableFile(creatorId: string, id: string): Promise<StudioFile> {
  const file = await prisma.studioFile.findFirst({ where: { id, creatorId, status: 'READY', deletedAt: null } });
  if (file) return file;
  if (await prisma.studioFile.findFirst({ where: { id, creatorId, status: 'SCANNING', deletedAt: null }, select: { id: true } })) throw stillScanning();
  throw notFound('File');
}

const alreadySent = (what: string) => codedError(httpStatus.CONFLICT, `This ${what} was already sent, so its files cannot change.`, 'STUDIO_FILE_LOCKED');

/** Every linked row must be this creator's own, and all of them must be about the same client. */
async function resolveLinks(creatorId: string, input: TFilePresign) {
  const clients = new Set<string>();
  if (input.clientId) clients.add((await ownClient(creatorId, input.clientId)).id);
  if (input.projectId) clients.add((await ownProject(creatorId, input.projectId)).clientId);
  if (input.invoiceId) {
    const row = await prisma.studioInvoice.findFirst({ where: { id: input.invoiceId, creatorId }, select: { clientId: true, status: true } });
    if (!row) throw notFound('Invoice');
    if (row.status !== 'DRAFT') throw alreadySent('invoice');
    clients.add(row.clientId);
  }
  if (input.contractId) {
    const row = await prisma.studioContract.findFirst({ where: { id: input.contractId, creatorId }, select: { clientId: true, status: true } });
    if (!row) throw notFound('Contract');
    if (row.status !== 'DRAFT') throw alreadySent('contract');
    clients.add(row.clientId);
  }
  if (clients.size > 1) throw new AppError(httpStatus.BAD_REQUEST, 'The client, project, invoice and contract must belong together.');
  return {
    clientId: [...clients][0] ?? null, projectId: input.projectId ?? null, invoiceId: input.invoiceId ?? null, contractId: input.contractId ?? null,
  };
}

/** Checks type, size, links and room, then saves the row. `open` gets the upload ready in storage first: when storage is off, no row is left behind. */
async function begin<T extends object>(creatorId: string, input: TFilePresign, open: (key: string) => Promise<T & { uploadId?: string }>) {
  const type = Object.keys(STUDIO_FILE_TYPES).includes(input.mime) ? STUDIO_FILE_TYPES[input.mime] : undefined;
  if (!type) throw codedError(httpStatus.BAD_REQUEST, 'This file type is not allowed. Use a photo, PDF, Word, Pages, MP4 or MOV file.', 'STUDIO_FILE_TYPE');
  if (input.sizeBytes > type.maxBytes) {
    throw codedError(httpStatus.BAD_REQUEST, `This file is too large (max ${type.maxBytes / 1024 / 1024} MB).`, 'STUDIO_FILE_SIZE');
  }
  const links = await resolveLinks(creatorId, input);
  const storageKey = `${studioKeyPrefix(creatorId)}${randomUUID()}.${type.ext}`;
  const upload = await open(storageKey);
  const file = await prisma.$transaction(async (tx) => {
    await lockCreator(tx, creatorId, 'files');
    const storage = await storageUse(creatorId, tx);
    if (storage.usedBytes + input.sizeBytes > storage.limitBytes) {
      throw codedError(httpStatus.CONFLICT, 'Your Studio storage is full. Delete files you no longer need.', 'STUDIO_STORAGE_FULL', storage);
    }
    return tx.studioFile.create({
      data: { creatorId, name: cleanFileName(input.name, type), mime: input.mime, sizeBytes: input.sizeBytes, storageKey, uploadId: upload.uploadId, ...links },
    });
  }).catch(async (err) => {
    if (upload.uploadId) await abortParts(storageKey, upload.uploadId).catch((e) => logger.warn({ err: e }, 'studio upload without a row not aborted'));
    throw err;
  });
  return { file, upload };
}

async function presign(creatorId: string, input: TFilePresign) {
  const { file, upload } = await begin(creatorId, input, (key) => uploadLink(key, input.mime, input.sizeBytes));
  return { fileId: file.id, ...upload, expiresIn: STUDIO_FILE_URL_SECONDS };
}

/** Number and exact size of every part of a file. */
export const partsOf = (sizeBytes: number) =>
  Array.from({ length: Math.ceil(sizeBytes / STUDIO_PART_BYTES) }, (_, i) => ({
    partNumber: i + 1, sizeBytes: Math.min(STUDIO_PART_BYTES, sizeBytes - i * STUDIO_PART_BYTES),
  }));

type TOpenUpload = Pick<StudioFile, 'id' | 'storageKey' | 'sizeBytes'>;

/** Which parts are in storage with the right size. Any other part has to be sent again. */
async function compareParts(file: TOpenUpload, uploadId: string) {
  const stored = await storedParts(file.storageKey, uploadId);
  if (!stored) return null;
  const good = new Map(stored.map((p) => [p.partNumber, p]));
  const all = partsOf(file.sizeBytes);
  const done = all.flatMap((p) => (good.get(p.partNumber)?.sizeBytes === p.sizeBytes ? [good.get(p.partNumber)!] : []));
  const missing = all.filter((p) => !done.some((d) => d.partNumber === p.partNumber));
  return { done, missing };
}

async function partsView(file: TOpenUpload, uploadId: string, doneParts: number[], missing: { partNumber: number; sizeBytes: number }[]) {
  return {
    fileId: file.id, partSize: STUDIO_PART_BYTES, partCount: partsOf(file.sizeBytes).length, doneParts,
    parts: await Promise.all(missing.map(async (p) => ({ ...p, uploadUrl: await partLink(file.storageKey, uploadId, p.partNumber, p.sizeBytes) }))),
    expiresIn: STUDIO_PART_URL_SECONDS,
  };
}

async function startMultipart(creatorId: string, input: TFilePresign) {
  const { file, upload } = await begin(creatorId, input, async (key) => ({ uploadId: await startParts(key, input.mime) }));
  return partsView(file, upload.uploadId, [], partsOf(file.sizeBytes));
}

/** After a stop: what storage already has, and new links for the rest. */
async function missingParts(creatorId: string, id: string) {
  const file = await findOwn(creatorId, id);
  if (file.status !== 'UPLOADING') throw codedError(httpStatus.CONFLICT, 'This file is already uploaded.', 'STUDIO_FILE_DONE');
  if (!file.uploadId) throw codedError(httpStatus.CONFLICT, 'This upload was not started in parts. Upload the file again.', 'STUDIO_FILE_NOT_IN_PARTS');
  const state = await compareParts(file, file.uploadId);
  if (!state) throw codedError(httpStatus.CONFLICT, 'This upload can no longer go on. Upload the file again.', 'STUDIO_UPLOAD_CLOSED');
  return partsView(file, file.uploadId, state.done.map((p) => p.partNumber), state.missing);
}

/** Puts the parts together. Done before, for example by a second tap, is fine: the file itself is checked next. */
async function join(file: TOpenUpload, uploadId: string) {
  const state = await compareParts(file, uploadId);
  if (!state) return;
  const partsMissing = (missing: number[]) => codedError(httpStatus.CONFLICT, 'Some parts of the file have not arrived yet.', 'STUDIO_FILE_PARTS_MISSING', { missing });
  if (state.missing.length) throw partsMissing(state.missing.map((p) => p.partNumber));
  if (await joinParts(file.storageKey, uploadId, state.done)) return;
  const again = await compareParts(file, uploadId);
  if (again) throw partsMissing(again.missing.map((p) => p.partNumber));
}

async function findOwn(creatorId: string, id: string) {
  const row = await prisma.studioFile.findFirst({
    where: { id, creatorId, deletedAt: null, status: { not: 'REJECTED' } },
    include: { invoice: { select: { status: true } }, contract: { select: { status: true } } },
  });
  if (!row) throw notFound('File');
  return row;
}

/** For an app that waits for the virus scan. A refused file is shown as REJECTED until the clean-up job removes it. */
async function one(creatorId: string, id: string) {
  const row = await prisma.studioFile.findFirst({ where: { id, creatorId, OR: [{ deletedAt: null }, { status: 'REJECTED' }] } });
  if (!row) throw notFound('File');
  return toRow(row);
}

const infected = () => codedError(httpStatus.BAD_REQUEST, 'This file contains a virus, so it was removed.', 'STUDIO_FILE_INFECTED');

/** The upload is done: the stored file must have the size and the type that were declared. Then it is scanned. */
async function complete(creatorId: string, id: string) {
  const file = await findOwn(creatorId, id);
  if (file.status !== 'UPLOADING') return toRow(file);
  if (file.uploadId) await join(file, file.uploadId);
  const real = await inspectObject(file.storageKey);
  if (!real) throw codedError(httpStatus.CONFLICT, 'The file has not arrived yet. Upload it again.', 'STUDIO_FILE_MISSING');
  const ok = real.sizeBytes === file.sizeBytes && STUDIO_FILE_TYPES[file.mime]?.fits(real.start) === true;
  if (!ok) {
    await prisma.studioFile.updateMany({ where: { id, status: 'UPLOADING' }, data: { status: 'REJECTED', uploadId: null, deletedAt: new Date() } });
    // The row stays until the file is gone: the clean-up job tries again when this fails.
    await removeObjects([file.storageKey]).catch((err) => logger.warn({ err, fileId: id }, 'rejected studio file not removed yet'));
    throw codedError(httpStatus.BAD_REQUEST, 'This file does not match its type or size, so it was removed.', 'STUDIO_FILE_REJECTED');
  }
  const status = scannedStatus(id);
  const moved = await prisma.studioFile.updateMany({
    where: { id, status: 'UPLOADING', deletedAt: null },
    data: {
      status,
      uploadId: null,
      // Sent while the upload was running: what the client got does not change any more.
      ...(file.invoice && file.invoice.status !== 'DRAFT' ? { invoiceId: null } : {}),
      ...(file.contract && file.contract.status !== 'DRAFT' ? { contractId: null } : {}),
    },
  });
  // Most files are scanned in a moment, so the app can use them at once. A large one goes on after the answer.
  if (moved.count && status === 'SCANNING' && (await scanWithin(scanFile(id))) === 'REJECTED') throw infected();
  return toRow(await findOwn(creatorId, id));
}

type TFileFilter = Pick<Prisma.StudioFileWhereInput, 'clientId' | 'projectId' | 'invoiceId' | 'contractId'> & { scanning?: 'true' | 'false' };

async function list(creatorId: string, page: Page, { scanning, ...filter }: TFileFilter) {
  const where: Prisma.StudioFileWhereInput = { creatorId, status: scanning === 'true' ? { in: ['READY', 'SCANNING'] } : 'READY', deletedAt: null, ...filter };
  const [rows, total] = await Promise.all([
    prisma.studioFile.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: page.skip, take: page.limit }),
    prisma.studioFile.count({ where }),
  ]);
  return { rows: rows.map(toRow), total };
}

/** Photos, videos and PDFs open in the app; everything else is always a download. */
export const studioFileUrl = (f: Pick<StudioFile, 'storageKey' | 'name' | 'mime'>) =>
  downloadLink(f.storageKey, { name: f.name, mime: f.mime, inline: ['image', 'video', 'pdf'].includes(STUDIO_FILE_TYPES[f.mime]?.kind) });

async function url(creatorId: string, id: string) {
  const file = await usableFile(creatorId, id);
  return { url: await studioFileUrl(file), expiresIn: STUDIO_FILE_URL_SECONDS };
}

/** Stops an upload in parts. Nobody has seen the file yet, so it may go also when its invoice was sent meanwhile. */
async function cancelParts(creatorId: string, id: string): Promise<boolean> {
  const where = { id, creatorId, status: 'UPLOADING', deletedAt: null, uploadId: { not: null } } satisfies Prisma.StudioFileWhereInput;
  const file = await prisma.studioFile.findFirst({ where });
  // uploadId stays: a part still on its way is removed once more by the clean-up job.
  if (!file?.uploadId || !(await prisma.studioFile.updateMany({ where, data: { status: 'REJECTED', deletedAt: new Date() } })).count) return false;
  await abortParts(file.storageKey, file.uploadId).catch((err) => logger.warn({ err, fileId: id }, 'cancelled studio upload not aborted yet'));
  return true;
}

/** Gone for the creator now; the clean-up job removes the stored file within STUDIO_FILE_KEEP_DAYS. */
async function remove(creatorId: string, id: string) {
  if (await cancelParts(creatorId, id)) return { id };
  const file = await findOwn(creatorId, id);
  if (file.contract && file.contract.status !== 'DRAFT') throw alreadySent('contract');
  if (file.invoice && !['DRAFT', 'VOID'].includes(file.invoice.status)) throw alreadySent('invoice');
  await prisma.$transaction([
    prisma.studioFile.update({ where: { id }, data: { deletedAt: new Date() } }),
    prisma.studioProfile.updateMany({ where: { creatorId, logoFileId: id }, data: { logoFileId: null } }),
  ]);
  return { id };
}

export const StudioFileService = { presign, startMultipart, missingParts, complete, one, list, url, remove };
