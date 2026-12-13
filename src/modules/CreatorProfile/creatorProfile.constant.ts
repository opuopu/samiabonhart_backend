/** Profile styles anyone can use. Everything else needs Makora Plus (PROF-04). */
export const FREE_PROFILE_STYLES = ['classic', 'sand'] as const;
export const PROFILE_STYLES = ['classic', 'sand', 'dusk', 'sage', 'ink', 'rose'] as const;

/** ADR-0015: a creator may leave Makora only when nothing is open and nothing is owed. */
export const CREATOR_LEAVE_BLOCKED = 'CREATOR_LEAVE_BLOCKED';
export const LEAVE_BLOCK_REASON = {
  activeBookings: 'ACTIVE_BOOKINGS',
  pendingPayout: 'PENDING_PAYOUT',
} as const;
export type TLeaveBlockReason = (typeof LEAVE_BLOCK_REASON)[keyof typeof LEAVE_BLOCK_REASON];
