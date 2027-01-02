import { createHash } from 'crypto';

// How a person is shown to somebody who only comes across them: as a review's author, in a meetup or its chat.

export const PERSON_SELECT = { displayName: true, handle: true, avatarUrl: true, privateBrowsing: true, deletedAt: true } as const;

type TPerson = { displayName: string | null; handle: string; avatarUrl: string | null; privateBrowsing: boolean; deletedAt?: Date | null };
export type TPublicPerson = { displayName: string | null; handle: string | null; avatarUrl: string | null };

/** Never the handle: with private browsing that would lead to their profile. */
export const shortName = (u: { displayName: string | null }) => (u.displayName ?? '').trim().split(/\s+/)[0] || 'Member';

/** Private browsing: first name and photo only. Deleted account: nothing of the person. Everyone sees themselves in full. */
export function publicPerson(u: TPerson, isSelf = false): TPublicPerson {
  if (u.deletedAt) return { displayName: 'Deleted user', handle: null, avatarUrl: null };
  if (u.privateBrowsing && !isSelf) return { displayName: shortName(u), handle: null, avatarUrl: u.avatarUrl };
  return { displayName: u.displayName, handle: u.handle, avatarUrl: u.avatarUrl };
}

/** Stands for the user id of a private person. The same inside one meetup, and no address takes it. */
export const coverId = (scope: string, userId: string) => `p_${createHash('sha256').update(`${scope}:${userId}`).digest('hex').slice(0, 32)}`;
