import type { Offer, OfferFormat, OfferKind } from '../../../generated/prisma/client';
import { isPlus } from '../../lib/plus';
import { isRemote } from './offer.remote';

/** Offers other people may see: on, not hidden by an admin, not a private chat copy (ADR-0020). */
export const LISTED_OFFER = { active: true, hiddenAt: null, kind: { not: 'CHAT' as const } };

type TOfferRow = { kind: OfferKind; format: OfferFormat; hiddenAt?: Date | null; hiddenReason?: string | null };

const splitHidden = <T extends TOfferRow>(offer: T) => {
  const { hiddenAt, hiddenReason, ...rest } = offer;
  void hiddenReason;
  return { rest, hidden: !!hiddenAt };
};

type TListedOffer = Pick<Offer, 'id' | 'kind' | 'title' | 'description' | 'format' | 'mode' | 'durationMin' | 'priceCents' | 'currency'> & Partial<Pick<Offer, 'goals'>>;
/** What other people get of an offer: a fixed list, whatever the row holds. */
const publicOffer = (o: TListedOffer) => ({
  id: o.id, kind: o.kind, title: o.title, description: o.description, format: o.format, mode: o.mode,
  ...(o.goals ? { goals: o.goals } : {}), durationMin: o.durationMin, priceCents: o.priceCents, currency: o.currency,
});

/**
 * LISTED_OFFER rows as a viewer sees them. Remote offers are left out while the creator has no Plus,
 * and `locked` while the viewer has none. Standard first, then custom; the order inside each is kept.
 */
export async function offersFor<T extends TListedOffer>(viewerId: string, creatorUserId: string, offers: T[], viewerPlus?: boolean) {
  const anyRemote = offers.some((o) => isRemote(o.format));
  const [creatorPlus, plus] = anyRemote ? await Promise.all([isPlus(creatorUserId), viewerPlus ?? isPlus(viewerId)]) : [false, false];
  const rank = (o: T) => (o.kind === 'CUSTOM' ? 1 : 0);
  return offers
    .filter((o) => creatorPlus || !isRemote(o.format))
    .sort((a, b) => rank(a) - rank(b))
    .map((o) => ({ ...publicOffer(o), locked: isRemote(o.format) && !plus }));
}

/** Offers as their owner sees them. The hide reason stays with the admins. */
export async function ownOffers<T extends TOfferRow>(userId: string, offers: T[]) {
  const plus = offers.some((o) => isRemote(o.format)) ? await isPlus(userId) : true;
  return offers.map((o) => {
    const { rest, hidden } = splitHidden(o);
    return { ...rest, hidden, paused: isRemote(o.format) && !plus };
  });
}
