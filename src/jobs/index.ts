import { logger } from '../lib/logger';
import { runTrustedJob } from '../modules/Trusted/trusted.service';
import { runAutoRelease, runExpiry, runPayouts } from './bookingJobs';

type TJob = { name: string; run: () => Promise<number>; everyMs?: number };

const DAY_MS = 24 * 60 * 60 * 1000;

const JOBS: TJob[] = [
  { name: 'booking-expiry', run: () => runExpiry() },
  { name: 'booking-auto-release', run: () => runAutoRelease() },
  { name: 'creator-payouts', run: () => runPayouts() },
  { name: 'trusted-refresh', everyMs: DAY_MS, run: async () => (await runTrustedJob()).changed },
];

const timers: NodeJS.Timeout[] = [];

/** Simple in-process runner. One run of each job at a time; jobs are idempotent so overlap across instances is safe. */
export function startJobs(intervalMs = Number(process.env.JOBS_INTERVAL_MS) || 60_000): void {
  if (process.env.JOBS_ENABLED === 'false') {
    logger.info('background jobs disabled');
    return;
  }
  for (const job of JOBS) {
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        const n = await job.run();
        if (n > 0) logger.info({ job: job.name, n }, 'job done');
      } catch (err) {
        logger.error({ err, job: job.name }, 'job failed');
      } finally {
        running = false;
      }
    };
    const t = setInterval(tick, job.everyMs ?? intervalMs);
    t.unref();
    timers.push(t);
    // Slow jobs also run once soon after start, so restarts can't keep pushing them back.
    if (job.everyMs) {
      const first = setTimeout(tick, intervalMs);
      first.unref();
      timers.push(first);
    }
  }
}

export function stopJobs(): void {
  while (timers.length) clearTimeout(timers.pop());
}
