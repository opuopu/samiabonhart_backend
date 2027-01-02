import { randomUUID } from 'crypto';
import httpStatus from 'http-status';
import type { Prisma, StudioFile } from '../../../generated/prisma/client';
import AppError, { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import type { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { downloadLink, inspectObject, removeObjects, uploadLink } from './studio.files.storage';
import { cleanFileName, STUDIO_FILE_TYPES, STUDIO_FILE_URL_SECONDS } from './studio.fileTypes';
import { lockCreator, notFound, ownClient, ownProject, StudioTx } from './studio.rules';
import { studioKeyPrefix } from './studio.storage';
import { TFilePresign } from './studio.validation';

const toRow = (f: StudioFile) => ({
  id: f.id, name: f.name, mime: f.mime, sizeBytes: f.sizeBytes, clientId: f.clientId, projectId: f.projectId,
  invoiceId: f.invoiceId, contractId: f.contractId, createdAt: f.createdAt,
});

/** Deleted files no longer count; an upload that has started does. */
export async function storageUse(creatorId: string, db: StudioTx | typeof prisma = prisma) {
  const [row] = await db.$queryRaw<{ used: number }[]>`
    SELECT COALESCE(SUM("sizeBytes"), 0)::float8 AS "used" FROM "studio_files" WHERE "creatorId" = ${creatorId} AND "deletedAt" IS NULL`;
  return { usedBytes: Number(row.used), limitBytes: Math.round((await ruleNumber('STUDIO_STORAGE_GB')) * 1024 ** 3) };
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

async function presign(creatorId: string, input: TFilePresign) {
  const type = Object.keys(STUDIO_FILE_TYPES).includes(input.mime) ? STUDIO_FILE_TYPES[input.mime] : undefined;
  if (!type) throw codedError(httpStatus.BAD_REQUEST, 'This file type is not allowed. Use a photo, PDF, Word, Pages, MP4 or MOV file.', 'STUDIO_FILE_TYPE');
  if (input.sizeBytes > type.maxBytes) {
    throw codedError(httpStatus.BAD_REQUEST, `This file is too large (max ${type.maxBytes / 1024 / 1024} MB).`, 'STUDIO_FILE_SIZE');
  }
  const links = await resolveLinks(creatorId, input);
  const storageKey = `${studioKeyPrefix(creatorId)}${randomUUID()}.${type.ext}`;
  // Signed first: when storage is off, no row is left behind.
  const upload = await uploadLink(storageKey, input.mime, input.sizeBytes);
  const file = await prisma.$transaction(async (tx) => {
    await lockCreator(tx, creatorId, 'files');
    const storage = await storageUse(creatorId, tx);
    if (storage.usedBytes + input.sizeBytes > storage.limitBytes) {
      throw codedError(httpStatus.CONFLICT, 'Your Studio storage is full. Delete files you no longer need.', 'STUDIO_STORAGE_FULL', storage);
    }
    return tx.studioFile.create({
      data: { creatorId, name: cleanFileName(input.name, type), mime: input.mime, sizeBytes: input.sizeBytes, storageKey, ...links },
    });
  });
  return { fileId: file.id, ...upload, expiresIn: STUDIO_FILE_URL_SECONDS };
}

async function findOwn(creatorId: string, id: string) {
  const row = await prisma.studioFile.findFirst({
    where: { id, creatorId, deletedAt: null, status: { not: 'REJECTED' } },
    include: { invoice: { select: { status: true } }, contract: { select: { status: true } } },
  });
  if (!row) throw notFound('File');
  return row;
}

/** The upload is done: the stored file must have the size and the type that were declared. */
async function complete(creatorId: string, id: string) {
  const file = await findOwn(creatorId, id);
  if (file.status === 'READY') return toRow(file);
  const real = await inspectObject(file.storageKey);
  if (!real) throw codedError(httpStatus.CONFLICT, 'The file has not arrived yet. Upload it again.', 'STUDIO_FILE_MISSING');
  const ok = real.sizeBytes === file.sizeBytes && STUDIO_FILE_TYPES[file.mime]?.fits(real.start) === true;
  if (!ok) {
    await prisma.studioFile.updateMany({ where: { id, status: 'UPLOADING' }, data: { status: 'REJECTED', deletedAt: new Date() } });
    // The row stays until the file is gone: the clean-up job tries again when this fails.
    await removeObjects([file.storageKey]).catch((err) => logger.warn({ err, fileId: id }, 'rejected studio file not removed yet'));
    throw codedError(httpStatus.BAD_REQUEST, 'This file does not match its type or size, so it was removed.', 'STUDIO_FILE_REJECTED');
  }
  await prisma.studioFile.updateMany({
    where: { id, status: 'UPLOADING', deletedAt: null },
    data: {
      status: 'READY',
      // Sent while the upload was running: what the client got does not change any more.
      ...(file.invoice && file.invoice.status !== 'DRAFT' ? { invoiceId: null } : {}),
      ...(file.contract && file.contract.status !== 'DRAFT' ? { contractId: null } : {}),
    },
  });
  return toRow(await findOwn(creatorId, id));
}

async function list(creatorId: string, page: Page, filter: Pick<Prisma.StudioFileWhereInput, 'clientId' | 'projectId' | 'invoiceId' | 'contractId'>) {
  const where: Prisma.StudioFileWhereInput = { creatorId, status: 'READY', deletedAt: null, ...filter };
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
  const file = await findOwn(creatorId, id);
  if (file.status !== 'READY') throw notFound('File');
  return { url: await studioFileUrl(file), expiresIn: STUDIO_FILE_URL_SECONDS };
}

/** Gone for the creator now; the clean-up job removes the stored file within STUDIO_FILE_KEEP_DAYS. */
async function remove(creatorId: string, id: string) {
  const file = await findOwn(creatorId, id);
  if (file.contract && file.contract.status !== 'DRAFT') throw alreadySent('contract');
  if (file.invoice && !['DRAFT', 'VOID'].includes(file.invoice.status)) throw alreadySent('invoice');
  await prisma.$transaction([
    prisma.studioFile.update({ where: { id }, data: { deletedAt: new Date() } }),
    prisma.studioProfile.updateMany({ where: { creatorId, logoFileId: id }, data: { logoFileId: null } }),
  ]);
  return { id };
}

export const StudioFileService = { presign, complete, list, url, remove };
