import { DateTime } from "luxon";
import { BookingStatus, type Prisma } from "@repo/database/client";
import { SYSTEM_TIMEZONE } from "../../services/timezone/timezone.service.js";
import { DROP_NOT_RECORDED_WHERE, isDropRecorded } from "../availability/vehicleEligibility.js";

/**
 * "Next booking at risk" (client, Nov 30 2026). Real case: a Baleno due back
 * 28 Nov 2:38 PM came back 29 Nov 9:16 AM; the next customer's booking of the
 * same car started 29 Nov 8:30 AM and nobody knew until they walked in.
 *
 * A pair (overdue rental, next booking) is AT RISK when:
 *   - the overdue rental is PICKED_UP, its endAt has passed and its drop is not
 *     recorded (isDropRecorded false) — the car is still out;
 *   - the next booking is CONFIRMED (not picked up yet), shares a vehicle with
 *     the overdue rental, belongs to another customer, starts after the
 *     overdue rental started, and starts within AT_RISK_WINDOW_MS of now — or
 *     its start has already passed.
 *
 * Pure: the worker (jobs/nextBookingAtRisk.worker.ts) and the overdue list
 * (services/booking/overdue-returns.service.ts) load rows and call this.
 */

export const AT_RISK_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The alert repeats this often until the booking is swapped or the car is back (client, Dec 30 2026). */
export const AT_RISK_REPEAT_SECONDS = 3 * 60 * 60;
/** No repeats from 11 PM to 7 AM IST; a pair's first alert is sent at any hour. */
const REPEAT_FROM_HOUR = 7;
const REPEAT_UNTIL_HOUR = 23;
/** Redis dedupe TTL: long enough to outlive any realistic overdue spell. */
export const AT_RISK_DEDUPE_TTL_SECONDS = 14 * 24 * 60 * 60;

export interface AtRiskOverdueRental {
  id: number;
  publicId: string;
  status: string;
  customerId: number;
  startAt: Date;
  endAt: Date;
  requiresManagerConfirmation?: boolean | null;
  returnedAt?: Date | null;
  vehicleIds: number[];
}

export interface AtRiskNextBooking {
  id: number;
  publicId: string;
  status: string;
  customerId: number;
  startAt: Date;
  deletedAt?: Date | null;
  vehicleIds: number[];
}

export interface AtRiskPair<O extends AtRiskOverdueRental = AtRiskOverdueRental, N extends AtRiskNextBooking = AtRiskNextBooking> {
  overdue: O;
  next: N;
  vehicleId: number;
}

/** The car of this rental is still out past its return time. */
export function isOverdueAndOut(rental: AtRiskOverdueRental, now: Date): boolean {
  if (rental.status !== BookingStatus.PICKED_UP) return false;
  if (rental.endAt.getTime() >= now.getTime()) return false;
  return !isDropRecorded(rental);
}

/** The next booking is waiting for the car and starts within the window (or already started). */
export function isNextBookingInWindow(next: AtRiskNextBooking, now: Date, windowMs = AT_RISK_WINDOW_MS): boolean {
  if (next.status !== BookingStatus.CONFIRMED || next.deletedAt) return false;
  return next.startAt.getTime() <= now.getTime() + windowMs;
}

/** Every at-risk pair, earliest next start first (ties by overdue then next id). */
export function findAtRiskPairs<O extends AtRiskOverdueRental, N extends AtRiskNextBooking>(
  overdueRentals: O[],
  nextBookings: N[],
  now: Date,
  windowMs = AT_RISK_WINDOW_MS,
): Array<AtRiskPair<O, N>> {
  const pairs: Array<AtRiskPair<O, N>> = [];
  for (const overdue of overdueRentals) {
    if (!isOverdueAndOut(overdue, now)) continue;
    const vehicles = new Set(overdue.vehicleIds);
    for (const next of nextBookings) {
      if (next.id === overdue.id) continue;
      if (next.customerId === overdue.customerId) continue;
      if (next.startAt.getTime() <= overdue.startAt.getTime()) continue;
      if (!isNextBookingInWindow(next, now, windowMs)) continue;
      const vehicleId = next.vehicleIds.find((v) => vehicles.has(v));
      if (vehicleId === undefined) continue;
      pairs.push({ overdue, next, vehicleId });
    }
  }
  pairs.sort(
    (a, b) =>
      a.next.startAt.getTime() - b.next.startAt.getTime() || a.overdue.id - b.overdue.id || a.next.id - b.next.id,
  );
  return pairs;
}

/**
 * One first alert per pair, then repeats (atRiskRepeatKey). endAt and startAt are part of the key: an extension or a
 * moved booking makes a new pair, alerted again only if it is still at risk.
 */
export function atRiskDedupeKey(pair: {
  overdue: { publicId: string; endAt: Date };
  next: { publicId: string; startAt: Date };
}): string {
  return `at-risk:${pair.overdue.publicId}:${pair.overdue.endAt.toISOString()}:${pair.next.publicId}:${pair.next.startAt.toISOString()}`;
}

/** Repeats are held overnight (IST). */
export function isRepeatHour(now: Date): boolean {
  const hour = DateTime.fromJSDate(now).setZone(SYSTEM_TIMEZONE).hour;
  return hour >= REPEAT_FROM_HOUR && hour < REPEAT_UNTIL_HOUR;
}

/** Notification key of a repeat: its own per AT_RISK_REPEAT_SECONDS slot (the first alert uses the plain key). */
export function atRiskRepeatKey(pairKey: string, now: Date): string {
  return `${pairKey}:repeat:${Math.floor(now.getTime() / (AT_RISK_REPEAT_SECONDS * 1000))}`;
}

/** "28 Nov 2:38 PM" in IST. */
export function atRiskTimeLabel(date: Date): string {
  return DateTime.fromJSDate(date).setZone(SYSTEM_TIMEZONE).toFormat("d MMM h:mm a");
}

export function atRiskMessage(args: {
  regNo: string | null | undefined;
  vehicleName: string | null | undefined;
  overdueEndAt: Date;
  nextCustomerName: string | null | undefined;
  nextStartAt: Date;
  now: Date;
}): { title: string; body: string } {
  const car = [args.regNo?.trim() || "Vehicle", args.vehicleName?.trim() ? `(${args.vehicleName.trim()})` : ""]
    .filter(Boolean)
    .join(" ");
  const who = args.nextCustomerName?.trim() || "another customer";
  const started = args.nextStartAt.getTime() <= args.now.getTime();
  return {
    title: "Next booking at risk",
    body:
      `${car} is overdue — due back ${atRiskTimeLabel(args.overdueEndAt)} — and is booked by ${who} ` +
      `${started ? "since" : "from"} ${atRiskTimeLabel(args.nextStartAt)}. Arrange a swap or contact the renter.`,
  };
}

// ── Prisma filters (kept next to the rule so the loaders agree with it) ──────

/** Overdue rentals whose car is still out (isOverdueAndOut, in SQL). */
export function overdueOutWhere(now: Date): Prisma.BookingWhereInput {
  return {
    status: BookingStatus.PICKED_UP,
    endAt: { lt: now },
    deletedAt: null,
    ...DROP_NOT_RECORDED_WHERE,
  };
}

/** CONFIRMED bookings of these vehicles starting by now + window (isNextBookingInWindow, in SQL). */
export function nextBookingCandidatesWhere(
  vehicleIds: number[],
  now: Date,
  windowMs = AT_RISK_WINDOW_MS,
): Prisma.BookingWhereInput {
  return {
    status: BookingStatus.CONFIRMED,
    deletedAt: null,
    startAt: { lte: new Date(now.getTime() + windowMs) },
    items: { some: { vehicleId: { in: vehicleIds } } },
  };
}
