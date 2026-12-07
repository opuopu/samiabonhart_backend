import * as Sentry from '@sentry/node';
import config from './config';

// Imported first in server.ts so Sentry sees every module. No PII is sent.
// Does nothing when SENTRY_DSN is empty.
if (config.sentry_dsn) {
  Sentry.init({
    dsn: config.sentry_dsn,
    environment: config.NODE_ENV,
    // This SDK version has no sendDefaultPii; dataCollection is its replacement. Everything personal is off.
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
  });
}
