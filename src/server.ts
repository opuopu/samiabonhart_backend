import './instrument';
import { Server } from 'http';
import app from './app';
import config from './config';
import { prisma } from './lib/prisma';
import { startJobs } from './jobs';
import { initRealtime } from './realtime';
import { logger } from './lib/logger';
import { ensureReferenceData } from './lib/referenceData';
import { seedAdminOnStart } from './lib/seedAdmin';
import { recalcMarkets } from './modules/SignupArea/market.service';
import { ensureMissingReferralCodes } from './modules/Referral/referral.code';
import { installAiProvider } from './lib/ai/anthropicProvider';

let server: Server;

async function main() {
  try {
    // Prisma connects automatically on first query, but we can explicitly connect
    await prisma.$connect();
    logger.info('database connected');
    logger.info(await ensureReferenceData(), 'reference data ready');
    logger.info({ count: await recalcMarkets() }, 'creator markets ready');
    logger.info({ count: await ensureMissingReferralCodes() }, 'missing referral codes ready');
    await seedAdminOnStart();
    installAiProvider();

    server = app.listen(config.port, () => {
      logger.info({ port: config.port }, 'server listening');
    });
    startJobs();
    initRealtime(server);
  } catch (err) {
    logger.fatal({ err }, 'failed to start server');
    await prisma.$disconnect();
    process.exit(1);
  }
}

main();

// Graceful shutdown handlers
process.on('unhandledRejection', async (err) => {
  logger.fatal({ err }, 'unhandled rejection, shutting down');
  if (server) {
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(1);
    });
  } else {
    await prisma.$disconnect();
    process.exit(1);
  }
});

process.on('uncaughtException', async (err) => {
  logger.fatal({ err }, 'uncaught exception, shutting down');
  await prisma.$disconnect();
  process.exit(1);
});

// Handle SIGTERM (e.g., from Docker or cloud platforms)
process.on('SIGTERM', async () => {
  logger.info('SIGTERM received, shutting down');
  if (server) {
    server.close(async () => {
      await prisma.$disconnect();
      logger.info('server closed');
      process.exit(0);
    });
  }
});

// Handle SIGINT (Ctrl+C)
process.on('SIGINT', async () => {
  logger.info('SIGINT received, shutting down');
  if (server) {
    server.close(async () => {
      await prisma.$disconnect();
      logger.info('server closed');
      process.exit(0);
    });
  }
});
