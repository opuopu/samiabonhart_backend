import { Buffer } from 'buffer';
import cors from 'cors';
import express, { Application } from 'express';
import globalErrorHandler from './middlewares/globalErrorhandler';
import notFound from './middlewares/notFound';
import router from './routes';
import cookieParser from 'cookie-parser';
import config from './config';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import pinoHttp from 'pino-http';
import { logger } from './lib/logger';
import { hideLinkToken } from './lib/logUrl';
import * as Sentry from '@sentry/node';
import { registerDisputeExecutor } from './modules/Booking/booking.dispute';

registerDisputeExecutor();

const app: Application = express();

app.set('trust proxy', 1);
app.use(helmet());
app.use(
  pinoHttp({
    logger,
    autoLogging: { ignore: (req) => req.url?.endsWith('/health') ?? false },
    serializers: { req: (req) => ({ ...req, url: hideLinkToken(String(req.url ?? '')), params: undefined }) },
  }),
);

//parsers
// Keep the raw body on webhook routes so vendor signatures can be checked.
app.use(
  express.json({
    verify: (req, _res, buf) => {
      const url = (req as { originalUrl?: string }).originalUrl ?? req.url ?? '';
      if (url.includes('/webhook')) (req as { rawBody?: Buffer }).rawBody = Buffer.from(buf);
    },
  }),
);
app.use(cors({ origin: config.cors_origins, credentials: true }));
app.use(cookieParser());

// Basic abuse limit for the whole API; stricter limits go on auth routes.
app.use(
  '/api/v1',
  rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }),
);

app.get('/api/v1/health', (req, res) => {
  res.status(200).json({ success: true, message: 'ok', data: { status: 'ok' } });
});

// application routes
app.use('/api/v1', router);

// Used by the Docker health check and uptime monitors.
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/', (req, res) => {
  res.status(200).json({
    message: 'Welcome to the API Service',
  });
});

// Report errors to Sentry (only when SENTRY_DSN is set), then answer the client.
if (config.sentry_dsn) Sentry.setupExpressErrorHandler(app);
app.use(globalErrorHandler);

//Not Found
app.use(notFound);

export default app;
