export const ANALYTICS_KIND = { lockedTap: 'LOCKED_TAP' } as const;
export const LOCKED_TAP_SOURCES = ['list', 'map', 'featured'] as const;

/** Per signed-in user. Taps are cheap; this only stops a client from flooding the table. */
export const LOCKED_TAP_LIMIT = { windowMs: 60_000, limit: 30 };
