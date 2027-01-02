import { randomBytes } from 'crypto';
import httpStatus from 'http-status';
import { Prisma, StudioContractStatus } from '../../../generated/prisma/client';
import AppError, { codedError } from '../../errors/AppError';
import { logger } from '../../lib/logger';
import { Page } from '../../lib/pagination';
import { prisma } from '../../lib/prisma';
import { ruleNumber } from '../../lib/ruleNumber';
import { readStoredObject } from '../Upload/upload.service';
import { isMakoraClient, makoraClientError, notFound, ownClient, ownProject } from './studio.rules';
import { putStudioObject, studioReadUrl } from './studio.storage';
import { DAY_MS } from './studio.time';
import { mailSignLink, signUrlOf } from './studioContract.mail';
import { pdfProblem, textPdf, toPrintable, TPdfProblem } from './studioContract.pdf';
import {
  assertOpen, contractNotFound, copyKeyFor, INCLUDE, sentKey, sha256, statusNow, TContract, withContract, withEntry,
} from './studioContract.shared';
import { ensureSignedPdf } from './studioContract.sign';
import { buildText, depositTooHigh, missingFields, OWN_PDF, readFields, TFieldValues } from './studioContract.templates';
import { TContractCreate, TContractUpdate } from './studioContract.validation';

/** Small enough to be emailed with the signature page. */
const MAX_CONTRACT_PDF_BYTES = 10 * 1024 * 1024;

const PDF_MESSAGE: Record<TPdfProblem, string> = {
  ENCRYPTED: 'This PDF is locked with a password or protection. Save a copy without it and upload that one.',
  BROKEN: 'We cannot open this PDF. Export it again and upload the new file.',
  TOO_MANY_PAGES: 'This PDF has more than 100 pages. Please upload a shorter one.',
};
const pdfError = (message: string) => codedError(httpStatus.BAD_REQUEST, message, 'STUDIO_CONTRACT_PDF');
const fileUnavailable = (message: string) => codedError(httpStatus.SERVICE_UNAVAILABLE, message, 'STUDIO_FILE_UNAVAILABLE');
const notDraft = () => codedError(httpStatus.CONFLICT, 'This contract was already sent, so it cannot be changed.', 'STUDIO_CONTRACT_SENT');

/** `fields` holds the label like STUDIO_CONTRACT_FIELDS does, `keys` the field keys of the template. */
function assertDeposit(values: TFieldValues) {
  if (!depositTooHigh(values)) return;
  throw codedError(httpStatus.BAD_REQUEST, 'The deposit cannot be higher than the price.', 'STUDIO_CONTRACT_DEPOSIT', { fields: ['Deposit'], keys: ['depositCents'] });
}

const fileIdOf = (c: TContract) => (c.templateKey === OWN_PDF ? ((c.fields as { fileId?: string }).fileId ?? null) : null);

function textOf(c: TContract): string {
  if (c.templateKey === OWN_PDF) return '';
  return buildText(c.templateKey, c.title, c.fields as TFieldValues, {
    creatorName: c.creator.displayName, businessName: c.creator.studio?.businessName ?? null, clientName: c.client.name, clientCompany: c.client.company,
  });
}

const view = (c: TContract) => ({
  id: c.id,
  title: c.title,
  clientId: c.clientId,
  clientName: c.client.name,
  projectId: c.projectId,
  templateKey: c.templateKey,
  fields: c.templateKey === OWN_PDF ? {} : c.fields,
  status: statusNow(c),
  previewText: c.status === 'DRAFT' ? toPrintable(textOf(c)).text : c.bodyText,
  sentAt: c.sentAt,
  viewedAt: c.viewedAt,
  decidedAt: c.decidedAt,
  expiresAt: c.expiresAt,
  signerName: c.signerName,
  signUrl: c.publicToken ? signUrlOf(c.publicToken) : null,
  fileId: fileIdOf(c),
});

async function own(creatorId: string, id: string): Promise<TContract> {
  const c = await prisma.studioContract.findFirst({ where: { id, creatorId }, include: INCLUDE });
  if (!c) throw contractNotFound();
  return c;
}

/** Their own client, and not one from Makora (R1). */
async function checkClient(creatorId: string, clientId: string) {
  if (await isMakoraClient(creatorId, await ownClient(creatorId, clientId))) throw makoraClientError();
}

async function checkProject(creatorId: string, clientId: string, projectId: string) {
  if ((await ownProject(creatorId, projectId)).clientId !== clientId) throw notFound('Project');
}

async function ownPdfFile(creatorId: string, fileId: string) {
  const file = await prisma.studioFile.findFirst({ where: { id: fileId, creatorId, status: 'READY', deletedAt: null } });
  if (!file) throw notFound('File');
  if (file.mime !== 'application/pdf') throw pdfError('Please choose a PDF file.');
  return file;
}

async function fieldsFor(creatorId: string, templateKey: string, fields: Record<string, unknown>, fileId: string | null | undefined) {
  if (templateKey === OWN_PDF) {
    if (fileId) await ownPdfFile(creatorId, fileId);
    return fileId ? { fileId } : {};
  }
  const { values, bad } = readFields(templateKey, fields);
  if (bad.length) throw codedError(httpStatus.BAD_REQUEST, `Please check: ${bad.join(', ')}.`, 'STUDIO_CONTRACT_FIELDS', { fields: bad });
  assertDeposit(values);
  return values;
}

async function list(creatorId: string, p: Page, q: { status?: string; clientId?: string }) {
  const where: Prisma.StudioContractWhereInput = { creatorId };
  const now = new Date();
  if (q.clientId) where.clientId = q.clientId;
  if (q.status === 'SENT') Object.assign(where, { status: 'SENT', expiresAt: { gt: now } });
  else if (q.status === 'EXPIRED') where.OR = [{ status: 'EXPIRED' }, { status: 'SENT', expiresAt: { lte: now } }];
  else if (q.status) {
    if (!Object.keys(StudioContractStatus).includes(q.status)) throw new AppError(httpStatus.BAD_REQUEST, 'Unknown status');
    where.status = q.status as StudioContractStatus;
  }
  const [rows, total] = await Promise.all([
    prisma.studioContract.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: p.skip, take: p.limit }),
    prisma.studioContract.count({ where }),
  ]);
  return { rows: rows.map(view), total };
}

async function create(creatorId: string, input: TContractCreate) {
  await checkClient(creatorId, input.clientId);
  if (input.projectId) await checkProject(creatorId, input.clientId, input.projectId);
  const fields = await fieldsFor(creatorId, input.templateKey, input.fields ?? {}, input.fileId);
  const row = await prisma.studioContract.create({
    data: { creatorId, clientId: input.clientId, projectId: input.projectId ?? null, title: input.title, templateKey: input.templateKey, fields },
  });
  return view(await own(creatorId, row.id));
}

/** A new draft with the same content, for one that expired, was declined or is needed again. */
async function duplicate(creatorId: string, id: string) {
  const c = await own(creatorId, id);
  await checkClient(creatorId, c.clientId);
  if (c.templateKey !== OWN_PDF) assertDeposit(c.fields as TFieldValues);
  const fileId = fileIdOf(c);
  // The uploaded PDF may be deleted by now: then the draft asks for a new one.
  const gone = fileId && !(await prisma.studioFile.findFirst({ where: { id: fileId, creatorId, status: 'READY', deletedAt: null } }));
  const row = await prisma.studioContract.create({
    data: {
      creatorId, clientId: c.clientId, projectId: c.projectId, title: c.title, templateKey: c.templateKey,
      fields: gone ? {} : (c.fields as Prisma.InputJsonValue),
    },
  });
  return view(await own(creatorId, row.id));
}

async function update(creatorId: string, id: string, input: TContractUpdate) {
  const c = await own(creatorId, id);
  if (c.status !== 'DRAFT') throw notDraft();
  const clientId = input.clientId ?? c.clientId;
  const moved = clientId !== c.clientId;
  if (moved) await checkClient(creatorId, clientId);
  // A project belongs to one client, so it does not move along to another one.
  const projectId = input.projectId !== undefined ? input.projectId : moved ? null : c.projectId;
  if (projectId && (moved || projectId !== c.projectId)) await checkProject(creatorId, clientId, projectId);
  const changed = c.templateKey === OWN_PDF ? input.fileId !== undefined : input.fields !== undefined;
  const fields = changed ? await fieldsFor(creatorId, c.templateKey, input.fields ?? {}, input.fileId) : undefined;
  const done = await prisma.studioContract.updateMany({
    where: { id, creatorId, status: 'DRAFT' }, data: { title: input.title, clientId, projectId, fields },
  });
  if (done.count === 0) throw notDraft();
  return view(await own(creatorId, id));
}

async function remove(creatorId: string, id: string) {
  await own(creatorId, id);
  const done = await prisma.studioContract.deleteMany({ where: { id, creatorId, status: 'DRAFT' } });
  if (done.count === 0) throw notDraft();
  return { id };
}

/** Exactly what the client will sign, with its hash. */
async function fixContent(c: TContract): Promise<{ bodyText: string; bodyHash: string }> {
  if (c.templateKey !== OWN_PDF) {
    const missing = missingFields(c.templateKey, c.fields as TFieldValues);
    if (missing.length) throw codedError(httpStatus.BAD_REQUEST, `Please fill in: ${missing.join(', ')}.`, 'STUDIO_CONTRACT_FIELDS', { fields: missing });
    assertDeposit(c.fields as TFieldValues);
    const { text, unsupported } = toPrintable(textOf(c));
    if (unsupported.length) {
      throw codedError(httpStatus.BAD_REQUEST, `Please remove these characters, they cannot be shown in the PDF: ${unsupported.slice(0, 10).join(' ')}`, 'STUDIO_CONTRACT_TEXT');
    }
    return { bodyText: text, bodyHash: sha256(text) };
  }
  const fileId = fileIdOf(c);
  if (!fileId) throw pdfError('Please add your PDF first.');
  const file = await ownPdfFile(c.creatorId, fileId);
  if (file.sizeBytes > MAX_CONTRACT_PDF_BYTES) throw pdfError('This PDF is too large. A contract can be up to 10 MB.');
  const stored = await readStoredObject(file.storageKey, MAX_CONTRACT_PDF_BYTES).catch((err) => {
    logger.warn({ err, contractId: c.id }, 'contract PDF not read');
    return null;
  });
  if (!stored) throw fileUnavailable('We could not read your PDF. Please try again.');
  const problem = await pdfProblem(stored.bytes);
  if (problem) throw pdfError(PDF_MESSAGE[problem]);
  const bodyHash = sha256(stored.bytes);
  try {
    await putStudioObject(sentKey(c, bodyHash), stored.bytes, 'application/pdf');
  } catch (err) {
    logger.error({ err, contractId: c.id }, 'sent contract copy not stored');
    throw fileUnavailable('We could not prepare your PDF. Please try again.');
  }
  return { bodyText: '', bodyHash };
}

async function send(creatorId: string, id: string) {
  const c = await own(creatorId, id);
  if (c.status !== 'DRAFT') throw notDraft();
  await checkClient(creatorId, c.clientId);
  if (!c.client.email) throw codedError(httpStatus.BAD_REQUEST, 'Add an email address for this client first.', 'STUDIO_CLIENT_EMAIL');
  const content = await fixContent(c);
  const now = new Date();
  const days = Math.max(1, await ruleNumber('STUDIO_CONTRACT_EXPIRY_DAYS'));
  // updatedAt: the draft must still be the one the text was made from.
  const done = await prisma.studioContract.updateMany({
    where: { id, creatorId, status: 'DRAFT', updatedAt: c.updatedAt },
    data: {
      ...content,
      status: 'SENT',
      publicToken: randomBytes(32).toString('base64url'),
      sentAt: now,
      expiresAt: new Date(now.getTime() + days * DAY_MS),
      audit: withEntry(c, {
        kind: 'SENT', at: now.toISOString(), hash: content.bodyHash, clientEmail: c.client.email, clientName: c.client.name,
        creatorName: c.creator.displayName, businessName: c.creator.studio?.businessName ?? null,
      }),
    },
  });
  if (done.count === 0) throw codedError(httpStatus.CONFLICT, 'This contract was just changed or sent. Please open it again.', 'STUDIO_CONTRACT_SENT');
  const sent = await own(creatorId, id);
  return { ...view(sent), emailSent: await mailSignLink(sent) };
}

async function resend(creatorId: string, id: string) {
  const c = await own(creatorId, id);
  assertOpen(c);
  if (await isMakoraClient(creatorId, c.client)) throw makoraClientError();
  if (!(await mailSignLink(c))) {
    throw codedError(httpStatus.BAD_GATEWAY, 'The email could not be sent. Please try again, or share the link yourself.', 'EMAIL_NOT_SENT');
  }
  await withContract(id, (tx, fresh) =>
    tx.studioContract.updateMany({ where: { id, creatorId }, data: { audit: withEntry(fresh, { kind: 'RESENT', at: new Date().toISOString() }) } }));
  return { ...view(c), emailSent: true };
}

async function voidContract(creatorId: string, id: string) {
  await own(creatorId, id);
  await withContract(id, async (tx, c) => {
    const now = new Date();
    assertOpen(c, now);
    await tx.studioContract.updateMany({
      where: { id, creatorId, status: 'SENT' }, data: { status: 'VOID', decidedAt: now, audit: withEntry(c, { kind: 'VOID', at: now.toISOString() }) },
    });
  });
  return view(await own(creatorId, id));
}

/** Signed: the signed copy. Before that: what was sent, or the draft as it is now. */
async function pdf(creatorId: string, id: string) {
  const c = await own(creatorId, id);
  const keyOf = async () => {
    if (c.status === 'SIGNED') return (await ensureSignedPdf(c)).key;
    if (c.templateKey !== OWN_PDF) {
      await putStudioObject(copyKeyFor(c), await textPdf(c.title, c.status === 'DRAFT' ? textOf(c) : c.bodyText), 'application/pdf');
      return copyKeyFor(c);
    }
    if (c.bodyHash) return sentKey(c, c.bodyHash);
    const fileId = fileIdOf(c);
    if (!fileId) throw pdfError('Please add your PDF first.');
    return (await ownPdfFile(creatorId, fileId)).storageKey;
  };
  try {
    return await studioReadUrl(await keyOf(), `${c.title}.pdf`);
  } catch (err) {
    if (err instanceof AppError) throw err;
    logger.error({ err, contractId: id }, 'contract PDF not ready');
    throw fileUnavailable('The PDF is not ready. Please try again in a few minutes.');
  }
}

export const StudioContractService = {
  list, create, duplicate, update, remove, send, resend, pdf, void: voidContract,
  get: async (creatorId: string, id: string) => view(await own(creatorId, id)),
};
