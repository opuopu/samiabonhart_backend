import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(process.cwd(), '.env') });

export default {
  NODE_ENV: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT) || 5000,
  bcrypt_salt_rounds: Number(process.env.BCRYPT_SALT_ROUND) || 12,
  google_places_api_key: process.env.GOOGLE_PLACES_API_KEY,
  sentry_dsn: process.env.SENTRY_DSN,
  database_url: process.env.DATABASE_URL,
  /** Public website base for links people share (BOOK-12). */
  /** Where booking problem reports are copied to (client notes 2026-12-24). */
  support_email: (process.env.SUPPORT_EMAIL || 'hello@getmakora.app').trim(),
  site_url: (process.env.SITE_URL || 'http://localhost:3000').replace(/\/+$/, ''),
  jwt_access_secret: process.env.JWT_ACCESS_SECRET,
  jwt_access_expires_in: process.env.JWT_ACCESS_EXPIRES_IN,
  jwt_refresh_secret: process.env.JWT_REFRESH_SECRET,
  jwt_refresh_expires_in: process.env.JWT_REFRESH_EXPIRES_IN,
  cors_origins: (process.env.CORS_ORIGINS || 'http://localhost:3000,http://localhost:3001')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
};
