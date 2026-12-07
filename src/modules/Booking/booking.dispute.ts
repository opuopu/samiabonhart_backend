import { DisputeResolution, setDisputeExecutor } from '../Admin/admin.service';
import { refundBooking, releaseBooking } from './booking.service';

/** Money move for an admin dispute decision (BOOK-11). SPLIT refunds `clientCents`; the rest goes to the creator less the fee. */
export async function executeDispute(bookingId: string, r: DisputeResolution, adminId: string): Promise<void> {
  switch (r.resolution) {
    case 'RELEASE':
      await releaseBooking(bookingId, adminId);
      return;
    case 'REFUND':
      await refundBooking(bookingId, { actorId: adminId });
      return;
    case 'SPLIT':
      await refundBooking(bookingId, { actorId: adminId, refundCents: r.clientCents });
      return;
  }
}

/** Called once at start-up (app.ts). */
export function registerDisputeExecutor(): void {
  setDisputeExecutor(executeDispute);
}
