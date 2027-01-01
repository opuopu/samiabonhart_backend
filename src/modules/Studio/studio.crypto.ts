import { Buffer } from 'buffer';
import crypto from 'crypto';
import config from '../../config';

// The creator's tax id at rest. AES-256-GCM, tied to the creator id so a value copied to another row does not open.

const key = (): Buffer => {
  if (!config.jwt_refresh_secret) throw new Error('JWT_REFRESH_SECRET is not set');
  return Buffer.from(crypto.hkdfSync('sha256', config.jwt_refresh_secret, '', 'makora:studio:tax-id:v1', 32));
};

export const encryptTaxId = (creatorId: string, taxId: string): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(creatorId));
  const data = Buffer.concat([cipher.update(taxId, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
};

/** Null when it cannot be opened, e.g. after JWT_REFRESH_SECRET was changed. */
export const decryptTaxId = (creatorId: string, stored: string | null): string | null => {
  if (!stored) return null;
  const k = key();
  try {
    const [iv, tag, data] = stored.split('.').map((p) => Buffer.from(p, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', k, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(creatorId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
};

/** All the apps ever get to see of it. */
export const taxIdLast4 = (creatorId: string, stored: string | null): string | null =>
  decryptTaxId(creatorId, stored)?.replace(/[^a-z0-9]/gi, '').slice(-4) ?? null;
