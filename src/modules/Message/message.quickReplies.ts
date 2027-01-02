import type { BookingStatus, OfferFormat } from '../../../generated/prisma/client';
import { isRemote } from '../Offer/offer.remote';

type TState = { status: BookingStatus; format?: OfferFormat | null; deliveryDueAt?: Date | null };

/** Ready-made answers that fit where the booking is. None while it waits for an answer, is disputed or is closed. */
export function quickRepliesFor(b: TState, isClient: boolean): string[] {
  switch (b.status) {
    case 'ACCEPTED':
    case 'ON_THE_WAY':
      return isRemote(b.format) ? ['Ready when you are', 'Running 5 min late'] : ['On my way', 'Running 5 min late', 'Where exactly are you?'];
    case 'STARTED':
      // No due date: nothing will be delivered, as after a lesson or a call.
      if (!b.deliveryDueAt) return ['Thank you!'];
      return isClient ? ['Thank you!', 'When will it be ready?'] : ['Thank you!', 'I am working on it'];
    case 'DELIVERED':
      return isClient ? ['Thank you!', 'I will look at it soon'] : ['Let me know what you think'];
    case 'CHANGES_REQUESTED':
      return isClient ? ['When will the new version be ready?'] : ['I am working on the changes', 'The new version comes soon'];
    default:
      return [];
  }
}
