export type TSubStatus = 'TRIAL' | 'ACTIVE' | 'GRACE' | 'PAYMENT_FAILED' | 'CANCELLED' | 'EXPIRED';
export type TSubPeriod = 'WEEKLY' | 'MONTHLY' | 'ANNUAL';
export type TSubStore = 'APPLE' | 'GOOGLE';

export const ACTIVE_SUB_STATUSES: TSubStatus[] = ['TRIAL', 'ACTIVE', 'GRACE'];

/** RevenueCat store -> our store. Other stores (Stripe, promotional) are not used. */
export const RC_STORE_MAP: Record<string, TSubStore> = {
  APP_STORE: 'APPLE',
  MAC_APP_STORE: 'APPLE',
  PLAY_STORE: 'GOOGLE',
  app_store: 'APPLE',
  mac_app_store: 'APPLE',
  play_store: 'GOOGLE',
};

/** Cancellation reasons that mean a refund: perks end now, not at period end. */
export const RC_REFUND_REASONS = ['CUSTOMER_SUPPORT'];
/** Expiration reasons that mean refunded or revoked: Studio gets no days of grace. */
export const RC_NO_GRACE_REASONS = ['CUSTOMER_SUPPORT', 'DEVELOPER_INITIATED'];

export const RC_API_BASE = 'https://api.revenuecat.com/v1';
export const RC_DEFAULT_ENTITLEMENT = 'plus';
/** Store products of Makora Studio carry "studio" in their id and grant this entitlement (and plus). */
export const RC_STUDIO_ENTITLEMENT = 'studio';

export type TSubTier = 'PLUS' | 'STUDIO';
export const tierFromProduct = (productId: string): TSubTier => (/studio/i.test(productId) ? 'STUDIO' : 'PLUS');
