import { z } from 'zod';

const chatRef = { conversationId: z.string().uuid().optional(), bookingId: z.string().uuid().optional() };
const oneChat = (b: { conversationId?: string; bookingId?: string }) => !!b.conversationId !== !!b.bookingId;
const ONE_CHAT = { message: 'Give conversationId or bookingId, not both' };

const sendBody = z
  .object({
    ...chatRef,
    sourceOfferId: z.string().uuid().optional(),
    title: z.string().trim().min(1).max(60),
    details: z.string().trim().min(1).max(300),
    durationMin: z.number().refine((n) => [15, 30, 45, 60].includes(n), 'Choose 15, 30, 45 or 60 minutes'),
    format: z.enum(['IN_PERSON', 'VIDEO', 'AUDIO']),
    priceCents: z.number().int().positive().multipleOf(100, 'Use whole dollars'),
    startsAt: z.string().datetime({ offset: true }),
    expiresIn: z.enum(['H24', 'D3', 'D7']),
  })
  .strict()
  .refine(oneChat, ONE_CHAT);

/** All optional. The place is used for an in-person offer only. */
const acceptBody = z.object({
  useCredit: z.boolean().optional(),
  whereKind: z.enum(['MY_LOCATION', 'MEET_HALFWAY', 'CREATOR_SPOT']).optional(),
  placeText: z.string().max(300).optional(),
});

export const chatRefQuery = z.object(chatRef).refine(oneChat, ONE_CHAT);
export const ChatOfferValidation = {
  send: z.object({ body: sendBody }),
  accept: z.object({ body: acceptBody.default({}) }),
};

export type TSendInput = z.infer<typeof sendBody>;
export type TAcceptInput = z.infer<typeof acceptBody>;
export type TChatRef = z.infer<typeof chatRefQuery>;
