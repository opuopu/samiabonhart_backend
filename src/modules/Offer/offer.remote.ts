import httpStatus from 'http-status';
import type { OfferFormat } from '../../../generated/prisma/client';
import AppError from '../../errors/AppError';
import { isPlus } from '../../lib/plus';
import { ruleBool } from '../../lib/ruleNumber';
import { UpgradeRequiredError } from '../../lib/upgrade';

// Video and audio offers (ADR-0020): Plus on both sides, and a switch until in-app calls are live.

export const OFFER_UNAVAILABLE = 'This offer is not available right now';

export const isRemote = (format: OfferFormat | null | undefined) => format === 'VIDEO' || format === 'AUDIO';

/** 409 while REMOTE_SESSIONS_ENABLED is off, so nobody pays for a call that cannot happen. */
export async function assertRemoteOpen() {
  if (!(await ruleBool('REMOTE_SESSIONS_ENABLED'))) throw new AppError(httpStatus.CONFLICT, 'Video and phone chats open soon');
}

/** The switch comes first: nobody should buy Plus for something that is not open yet. */
export async function assertRemoteBookable(clientId: string, creatorUserId: string) {
  await assertRemoteOpen();
  if (!(await isPlus(clientId))) throw new UpgradeRequiredError('Makora Plus is needed for video and phone chats', 'remote_requires_plus');
  if (!(await isPlus(creatorUserId))) throw new AppError(httpStatus.CONFLICT, OFFER_UNAVAILABLE);
}

/** Creator side: make, edit or switch on a remote offer. */
export async function assertCreatorPlus(userId: string) {
  if (!(await isPlus(userId))) throw new UpgradeRequiredError('Makora Plus is needed for video and phone offers', 'offer_requires_plus');
}
