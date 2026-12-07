export const MILES_TO_METERS = 1609.344;
export const DEFAULT_PAGE_LIMIT = 30;
export const MIN_FEATURED_RATING = 4.5;

/** Thrown when a free user asks for something only Plus can open. Answered as 402 { upgrade: true }. */
export class UpgradeRequiredError extends Error {
  constructor(message = 'Makora Plus is needed for this') {
    super(message);
    this.name = 'UpgradeRequiredError';
  }
}
