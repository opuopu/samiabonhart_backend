/** Round to 2 decimals (about 1 km). Exact coordinates are never stored. */
export const roundCoord = (n: number) => Math.round(n * 100) / 100;

export const PRIVATE_USER_SELECT = {
  id: true, email: true, handle: true, displayName: true, avatarUrl: true, bio: true, role: true, interests: true,
  placeName: true, lat: true, lng: true, homeCity: true, idStatus: true, blueCheck: true,
  privateBrowsing: true, publicProfile: true, notificationPrefs: true, createdAt: true,
} as const;
