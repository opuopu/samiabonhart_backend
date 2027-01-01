import { codedError } from '../../errors/AppError';
import httpStatus from 'http-status';
import type { Prisma } from '../../../generated/prisma/client';
import { isStudio } from '../../lib/plus';
import { prisma } from '../../lib/prisma';
import { ruleBool } from '../../lib/ruleNumber';
import { hadStudio } from './studio.access';
import { encryptTaxId, taxIdLast4 } from './studio.crypto';
import { LOGO_MAX_BYTES, LOGO_TYPES } from './studio.fileTypes';
import { storageUse, studioFileUrl } from './studio.files.service';
import { notFound, studioSettings } from './studio.rules';
import { TSettingsInput } from './studio.validation';

/** For every signed-in user. Clients, and creators without a profile, simply do not have Studio. */
async function access(userId: string) {
  const [enabled, creator] = await Promise.all([ruleBool('STUDIO_ENABLED'), prisma.creatorProfile.findUnique({ where: { userId }, select: { id: true, status: true } })]);
  if (!creator) return { enabled, isStudio: false, readOnly: false, welcomeSeen: false };
  const [plan, had, settings] = await Promise.all([isStudio(userId), hadStudio(userId, creator.id), studioSettings(creator.id)]);
  const active = plan && creator.status !== 'LEFT';
  return { enabled, isStudio: active, readOnly: !active && had, welcomeSeen: !!settings.welcomeSeenAt };
}

async function logoUrl(creatorId: string, logoFileId: string | null): Promise<string | null> {
  if (!logoFileId) return null;
  const file = await prisma.studioFile.findFirst({ where: { id: logoFileId, creatorId, status: 'READY', deletedAt: null } });
  return file ? studioFileUrl(file) : null;
}

async function get(creatorId: string) {
  const [s, creator, storage] = await Promise.all([
    studioSettings(creatorId),
    prisma.creatorProfile.findUniqueOrThrow({ where: { id: creatorId }, select: { payoutReady: true } }),
    storageUse(creatorId),
  ]);
  return {
    businessName: s.businessName,
    logoFileId: s.logoFileId,
    logoUrl: await logoUrl(creatorId, s.logoFileId),
    address: s.address,
    taxIdLast4: taxIdLast4(creatorId, s.taxIdEnc),
    invoicePrefix: s.invoicePrefix,
    nextInvoiceNo: s.nextInvoiceNo,
    defaultTerms: s.defaultTerms,
    defaultTaxBp: s.defaultTaxBp,
    remindersOn: s.remindersOn,
    reminderDays: s.reminderDays,
    taxSetAsidePct: s.taxSetAsidePct,
    timeZone: s.timeZone,
    payoutReady: creator.payoutReady,
    storage,
  };
}

async function update(creatorId: string, input: TSettingsInput) {
  const { taxId, welcomeSeen, setupDismissed, ...rest } = input;
  if (rest.logoFileId) {
    const file = await prisma.studioFile.findFirst({ where: { id: rest.logoFileId, creatorId, status: 'READY', deletedAt: null }, select: { mime: true, sizeBytes: true } });
    if (!file) throw notFound('File');
    if (!LOGO_TYPES.includes(file.mime)) throw codedError(httpStatus.BAD_REQUEST, 'The logo must be a JPG or PNG image.', 'STUDIO_FILE_TYPE');
    if (file.sizeBytes > LOGO_MAX_BYTES) throw codedError(httpStatus.BAD_REQUEST, 'The logo is too large (max 5 MB).', 'STUDIO_FILE_SIZE');
  }
  const now = new Date();
  const data = {
    ...rest,
    ...(taxId === undefined ? {} : { taxIdEnc: taxId === null ? null : encryptTaxId(creatorId, taxId) }),
    ...(welcomeSeen ? { welcomeSeenAt: now } : {}),
    ...(setupDismissed ? { setupDismissedAt: now } : {}),
  } satisfies Prisma.StudioProfileUncheckedUpdateInput;
  await prisma.studioProfile.upsert({ where: { creatorId }, update: data, create: { creatorId, ...data } });
  return get(creatorId);
}

export const StudioSettingsService = { access, get, update };
