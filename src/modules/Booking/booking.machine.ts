import httpStatus from 'http-status';
import AppError from '../../errors/AppError';
import { TBookingStatus, TRANSITIONS } from './booking.constant';

export function canTransition(from: TBookingStatus, to: TBookingStatus): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: TBookingStatus, to: TBookingStatus): void {
  if (!canTransition(from, to)) {
    throw new AppError(httpStatus.CONFLICT, `Booking cannot move from ${from} to ${to}`);
  }
}
