import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { checkContact, contactBlocked } from '../../lib/contactBlocker';
import { recordViolation } from '../Strike/violation.service';

/** The place of a request, trimmed. At the client's place the address is required. A call has no place. */
export function placeFor(whereKind: string, placeText: string | null | undefined): string | null {
  if (whereKind === 'VIDEO_CALL') return null;
  const place = placeText?.trim() || null;
  if (whereKind === 'MY_LOCATION' && !place) throw codedError(httpStatus.BAD_REQUEST, 'Add the address where you will meet', 'PLACE_REQUIRED');
  return place;
}

/** The message names the field, so the client knows which one to change. */
export async function assertNoContact(userId: string, input: { brief?: string | null; placeText?: string | null }) {
  const note = checkContact(input.brief);
  const place = checkContact(input.placeText);
  if (!note.blocked && !place.blocked) return;
  await recordViolation(userId, 'NOTE', [...note.reasons, ...place.reasons]);
  const where = note.blocked && place.blocked ? 'in the note or the address' : note.blocked ? 'in the note' : 'in the address';
  throw new AppError(httpStatus.BAD_REQUEST, contactBlocked(where));
}
