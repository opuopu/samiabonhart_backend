/**
 * The one answer to "is this person's ID checked?", for screens and for gates.
 * The truth is the user row: Persona's approval sets idStatus and blueCheck together, and a later refusal takes both away.
 * Both are needed, so a half-written row never opens a gate. CreatorProfile.idStatus is a copy for search only.
 */
export type TIdFields = { idStatus: string; blueCheck: boolean };
export type TIdStatus = 'NONE' | 'PENDING' | 'VERIFIED' | 'FAILED';

/** The saved status. VERIFIED without the blue check counts as not started, so the person can do the check. */
export const idStatusOf = (u: TIdFields | null | undefined): TIdStatus =>
  !u || (u.idStatus === 'VERIFIED' && u.blueCheck !== true) ? 'NONE' : (u.idStatus as TIdStatus);

export const isIdVerified = (u: TIdFields | null | undefined): boolean => idStatusOf(u) === 'VERIFIED';
