import type { Prisma } from '../../../generated/prisma/client';
import { PERSON_SELECT, publicPerson } from '../../lib/publicPerson';

// A review as its readers get it. A fixed list: the row also holds the client's tip, its payment and the booking.

export const REVIEW_SELECT = {
  id: true, authorId: true, rating: true, chips: true, text: true, reply: true, createdAt: true, author: { select: PERSON_SELECT },
} satisfies Prisma.ReviewSelect;

type TReviewRow = Prisma.ReviewGetPayload<{ select: typeof REVIEW_SELECT }>;

/** `authorId` is there only on the reader's own review: the app hides "Report" when it is the reader's id. */
export function reviewFor(viewerId: string, r: TReviewRow, seen: { hiddenPhotos: Set<string>; reported: Set<string> }) {
  const mine = r.authorId === viewerId;
  const author = publicPerson(r.author, mine);
  return {
    id: r.id, rating: r.rating, chips: r.chips, text: r.text, reply: r.reply, createdAt: r.createdAt,
    mine, reportedByMe: seen.reported.has(r.id), ...(mine ? { authorId: viewerId } : {}),
    author: { ...author, avatarUrl: author.avatarUrl && !seen.hiddenPhotos.has(author.avatarUrl) ? author.avatarUrl : null },
  };
}

/** The answer to the person who wrote a reply. They know whose review it is, not what was paid. */
export const repliedReview = (r: Pick<TReviewRow, 'id' | 'rating' | 'chips' | 'text' | 'reply' | 'createdAt'>) => ({
  id: r.id, rating: r.rating, chips: r.chips, text: r.text, reply: r.reply, createdAt: r.createdAt,
});
