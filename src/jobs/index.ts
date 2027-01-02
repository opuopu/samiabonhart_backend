import { logger } from '../lib/logger';
import { purgeIdempotencyKeys } from '../middlewares/idempotency';
import { runTrustedJob } from '../modules/Trusted/trusted.service';
import { expireSeatHolds, settleSeats } from '../modules/SeatPayment/seatPayment.service';
import { runCreditExpiry, runCreditExpiryReminders } from './creditJobs';
import { runCallReminders } from './callJobs';
import { runCompPlusReminders } from './compPlusJobs';
import { runMeetupReminders, runWorkshopReminders } from './meetupJobs';
import { runPlanProblems } from './planProblemJobs';
import { runPlusTrialReminders } from './plusTrialJobs';
import { runStudioDepositRefunds, runStudioRequestExpiry } from './studioBookingJobs';
import { runStudioContractExpiry, runStudioSignedCopies } from './studioContractJobs';
import { runStudioOverdue, runStudioPaymentCheck, runStudioReminders } from './studioInvoiceJobs';
import { runStudioEventReminders, runStudioFileCleanup, runStudioFileScan, runStudioPlanEnded } from './studioJobs';
import { runStudioAccountFiles, runStudioClientPurge, runStudioRecordExpiry } from './studioRetentionJobs';
import { runAttachmentScans } from '../modules/Attachment/attachment.scan';
import { runUnsentUploadCleanup } from './uploadJobs';
import { runDataExportCleanup, runDataExports } from '../modules/DataExport/dataExport.service';
import { runDeliveryPreviews } from '../modules/Booking/booking.preview';
import { confirmMissedPayments } from '../modules/Payment/payment.confirm';
import { runAvailableNowOff, runAvailableNowResume } from '../modules/CreatorProfile/availableNow';
import { runChatOfferCompletion, runChatOfferExpiry } from './chatOfferJobs';
import { runAcceptRecovery, runAutoRelease, runAutoReleaseReminders, runDeliveryReminders, runExpiry, runNoDeliveryRefunds, runPayouts, runTakenCleanup, runVoidRetries } from './bookingJobs';

type TJob = { name: string; run: () => Promise<number>; everyMs?: number };

const DAY_MS = 24 * 60 * 60 * 1000;

const JOBS: TJob[] = [
  { name: 'available-now-off', run: () => runAvailableNowOff() },
  { name: 'available-now-resume', run: () => runAvailableNowResume() },
  { name: 'booking-accept-recovery', run: () => runAcceptRecovery() },
  { name: 'booking-taken-cleanup', run: () => runTakenCleanup() },
  { name: 'booking-void-retry', run: () => runVoidRetries() },
  { name: 'payment-check', run: () => confirmMissedPayments() },
  { name: 'chat-offer-completion', run: () => runChatOfferCompletion() },
  { name: 'chat-offer-expiry', run: () => runChatOfferExpiry() },
  { name: 'booking-expiry', run: () => runExpiry() },
  { name: 'booking-auto-release-reminder', run: () => runAutoReleaseReminders() },
  { name: 'booking-auto-release', run: () => runAutoRelease() },
  { name: 'attachment-scan', run: () => runAttachmentScans() },
  { name: 'delivery-previews', run: () => runDeliveryPreviews() },
  { name: 'booking-delivery-reminder', everyMs: 5 * 60 * 1000, run: () => runDeliveryReminders() },
  { name: 'booking-no-delivery-refund', everyMs: 5 * 60 * 1000, run: () => runNoDeliveryRefunds() },
  { name: 'call-reminder', run: () => runCallReminders() },
  { name: 'seat-hold-expiry', run: () => expireSeatHolds() },
  { name: 'seat-settlement', everyMs: 15 * 60 * 1000, run: () => settleSeats() },
  { name: 'creator-payouts', run: () => runPayouts() },
  { name: 'idempotency-purge', everyMs: 60 * 60 * 1000, run: () => purgeIdempotencyKeys() },
  { name: 'credit-expiry', everyMs: DAY_MS, run: () => runCreditExpiry() },
  { name: 'credit-expiry-reminder', everyMs: DAY_MS, run: () => runCreditExpiryReminders() },
  { name: 'comp-plus-reminder', everyMs: 60 * 60 * 1000, run: () => runCompPlusReminders() },
  { name: 'plus-trial-reminder', everyMs: 60 * 60 * 1000, run: () => runPlusTrialReminders() },
  { name: 'plus-problems', everyMs: DAY_MS, run: () => runPlanProblems() },
  { name: 'unsent-upload-cleanup', everyMs: 60 * 60 * 1000, run: () => runUnsentUploadCleanup() },
  { name: 'meetup-reminder', everyMs: 5 * 60 * 1000, run: () => runMeetupReminders() },
  { name: 'workshop-reminder', everyMs: 5 * 60 * 1000, run: () => runWorkshopReminders() },
  { name: 'data-export', run: () => runDataExports() },
  { name: 'data-export-cleanup', everyMs: 60 * 60 * 1000, run: () => runDataExportCleanup() },
  { name: 'studio-request-expiry', run: () => runStudioRequestExpiry() },
  { name: 'studio-deposit-refund', everyMs: 5 * 60 * 1000, run: () => runStudioDepositRefunds() },
  { name: 'studio-contract-expiry', run: () => runStudioContractExpiry() },
  { name: 'studio-signed-copies', run: () => runStudioSignedCopies() },
  { name: 'studio-event-reminder', run: () => runStudioEventReminders() },
  { name: 'studio-invoice-reminder', everyMs: 15 * 60 * 1000, run: () => runStudioReminders() },
  { name: 'studio-invoice-overdue', everyMs: 15 * 60 * 1000, run: () => runStudioOverdue() },
  { name: 'studio-payment-check', everyMs: 5 * 60 * 1000, run: () => runStudioPaymentCheck() },
  { name: 'studio-file-scan', run: () => runStudioFileScan() },
  { name: 'studio-file-cleanup', everyMs: 60 * 60 * 1000, run: () => runStudioFileCleanup() },
  { name: 'studio-account-files', everyMs: 60 * 60 * 1000, run: () => runStudioAccountFiles() },
  { name: 'studio-client-purge', everyMs: 60 * 60 * 1000, run: () => runStudioClientPurge() },
  { name: 'studio-record-expiry', everyMs: DAY_MS, run: () => runStudioRecordExpiry() },
  { name: 'studio-plan-ended', everyMs: 60 * 60 * 1000, run: () => runStudioPlanEnded() },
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
