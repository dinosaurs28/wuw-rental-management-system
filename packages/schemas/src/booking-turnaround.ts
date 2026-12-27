/**
 * Turnaround between two bookings of the same car (client request, Oct 2026):
 * a car is free for a new booking only from BOOKING_TURNAROUND_HOURS after an
 * existing booking's scheduled return, and a new booking must end at least
 * that long before an existing booking's pickup. Once fleet records the drop,
 * the returned booking stops blocking (the car is free at once).
 */

import { MONTHLY_MIN_DAYS } from "./booking-window.js";

/** Hours a car is kept between one booking's return and the next pickup. */
export const BOOKING_TURNAROUND_HOURS = 3;
export const BOOKING_TURNAROUND_MS = BOOKING_TURNAROUND_HOURS * 60 * 60 * 1000;

/**
 * Monthly rentals renew around their due date, some a day or so after it
 * (client, Dec 2026): the car is kept this long after the due date for its
 * customer, so nobody else can book it for those days in advance. Once fleet
 * records the drop the car is free at once, as after any rental.
 */
export const MONTHLY_RENEWAL_BUFFER_HOURS = 48;
export const MONTHLY_RENEWAL_BUFFER_MS = MONTHLY_RENEWAL_BUFFER_HOURS * 60 * 60 * 1000;

/** Booked by the month: a MONTHLY booking, or one of MONTHLY_MIN_DAYS (30) or more whatever its stored type. */
export function isMonthlyRental(b: { rentalPeriodType?: string | null; startAt: Date; endAt: Date }): boolean {
  if (b.rentalPeriodType === "MONTHLY") return true;
  return b.endAt.getTime() - b.startAt.getTime() >= MONTHLY_MIN_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * Whether an existing booking [existingStart, existingEnd) keeps the car from
 * a new window [start, end) with `turnaroundMs` either side: the new pickup
 * must be at least turnaroundMs after the existing return, or the new return
 * at least turnaroundMs before the existing pickup.
 */
export function windowsConflictWithTurnaround(
  existingStartMs: number,
  existingEndMs: number,
  startMs: number,
  endMs: number,
  turnaroundMs: number = BOOKING_TURNAROUND_MS,
  /** Kept after the existing return when longer than the turnaround (a monthly rental's renewal buffer). */
  afterReturnMs: number = turnaroundMs,
): boolean {
  const t = Math.max(0, turnaroundMs);
  return existingStartMs < endMs + t && startMs < existingEndMs + Math.max(t, afterReturnMs);
}
