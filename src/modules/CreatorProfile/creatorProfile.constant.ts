/** Profile styles anyone can use. Everything else needs Makora Plus (PROF-04). */
export const FREE_PROFILE_STYLES = ['classic', 'sand'] as const;
export const PROFILE_STYLES = ['classic', 'sand', 'dusk', 'sage', 'ink', 'rose'] as const;

/** "Available now" never turns off by time sooner than this, whatever the business rule says. */
export const AVAILABLE_NOW_FLOOR_MIN = 480;

/** Extras a creator can list next to the main camera. */
export const GEAR_EXTRAS = ['TRIPOD', 'GIMBAL', 'LIGHTS', 'MICROPHONE', 'DRONE', 'EDITING_SOFTWARE'] as const;
/** Creator level picked in setup ("What do you make?"). */
export const CREATOR_LEVELS = ['STARTING', 'SOME', 'PRO'] as const;

/** A live creator with no camera yet: the app asks them to add their gear. */
export const needsGear = (c: { status?: string | null; gearCamera?: string | null } | null | undefined): boolean =>
  c?.status === 'APPROVED' && !c.gearCamera;

/** ADR-0015: a creator may leave Makora only when nothing is open and nothing is owed. */
export const CREATOR_LEAVE_BLOCKED = 'CREATOR_LEAVE_BLOCKED';
export const LEAVE_BLOCK_REASON = {
  activeBookings: 'ACTIVE_BOOKINGS',
  pendingPayout: 'PENDING_PAYOUT',
} as const;
export type TLeaveBlockReason = (typeof LEAVE_BLOCK_REASON)[keyof typeof LEAVE_BLOCK_REASON];
