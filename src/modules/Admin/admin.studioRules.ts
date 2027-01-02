import httpStatus from 'http-status';
import AppError, { codedError } from '../../errors/AppError';
import { isScannerConfigured } from '../../lib/clamd';

// Same limits as the admin Business rules page (rulesMeta.ts), for the Makora Studio rules (ADR-0026).
type Limit = { label: string; min: number; max: number; whole: boolean };
const LIMITS: Record<string, Limit> = {
  STUDIO_INVOICE_FEE_RATE: { label: 'Makora fee', min: 0, max: 0.3, whole: false },
  STUDIO_CARD_FEE_RATE: { label: 'Card fee', min: 0, max: 0.1, whole: false },
  STUDIO_CARD_FEE_FIXED_CENTS: { label: 'Fixed card fee in cents', min: 0, max: 500, whole: true },
  STUDIO_STORAGE_GB: { label: 'Storage in GB', min: 1, max: 1000, whole: true },
  STUDIO_CONTRACT_EXPIRY_DAYS: { label: 'Days to sign a contract', min: 1, max: 365, whole: true },
  STUDIO_REQUEST_EXPIRY_HOURS: { label: 'Hours to answer a request', min: 1, max: 336, whole: true },
  // The legal text promises 30 days at most, 7 days of grace and 7 years at least.
  STUDIO_FILE_KEEP_DAYS: { label: 'Days a deleted file is kept', min: 1, max: 30, whole: true },
  STUDIO_GRACE_DAYS: { label: 'Days Studio stays usable after a plan ends', min: 0, max: 60, whole: true },
  STUDIO_RECORD_KEEP_YEARS: { label: 'Years records are kept', min: 7, max: 30, whole: true },
};

const bad = (message: string) => new AppError(httpStatus.BAD_REQUEST, message);

export const isStudioRule = (key: string) => key.startsWith('STUDIO_');

/** Throws 400 when a Makora Studio rule has the wrong type or does not fit its limits. */
export function assertStudioRule(key: string, value: unknown): void {
  if (key === 'STUDIO_ENABLED') {
    if (typeof value !== 'boolean') throw bad('Makora Studio must be true or false');
    // Creators and their clients open each other's files, so none may go unscanned (ADR-0026).
    if (value && process.env.NODE_ENV === 'production' && !isScannerConfigured()) {
      throw codedError(httpStatus.CONFLICT, 'Set up the virus scanner first: add CLAMAV_HOST on the server, then switch Makora Studio on.', 'STUDIO_SCANNER_MISSING');
    }
    return;
  }
  const limit = Object.prototype.hasOwnProperty.call(LIMITS, key) ? LIMITS[key] : undefined;
  if (!limit) throw bad('Unknown Makora Studio rule');
  if (typeof value !== 'number' || !Number.isFinite(value) || (limit.whole && !Number.isInteger(value))) {
    throw bad(`${limit.label} must be a ${limit.whole ? 'whole ' : ''}number`);
  }
  if (value < limit.min || value > limit.max) throw bad(`${limit.label} must be ${limit.min} to ${limit.max}`);
}
