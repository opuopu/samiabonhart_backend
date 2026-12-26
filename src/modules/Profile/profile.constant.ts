/** Round to 2 decimals (about 1 km). Exact coordinates are never stored. */
export const roundCoord = (n: number) => Math.round(n * 100) / 100;

/** Languages the app offers. Add one here only when its translation ships. */
export const SUPPORTED_LANGUAGES = ['en'] as const;

export const PRIVATE_USER_SELECT = {
  id: true, email: true, handle: true, displayName: true, avatarUrl: true, coverUrl: true, bio: true, role: true, interests: true,
  placeName: true, lat: true, lng: true, homeCity: true, idStatus: true, blueCheck: true,
  privateBrowsing: true, publicProfile: true, notificationPrefs: true, createdAt: true,
  mapVisibility: true, distanceUnit: true, language: true,
} as const;
