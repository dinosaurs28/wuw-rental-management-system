/**
 * Booking window rules (IST). Keep in sync with mobile/lib/bookingWindow.ts.
 *
 * Standard (hourly / 12 h / daily / multi-day) bookings:
 *   1. WINDOW   — the PICKUP must be on or before 23:59:59.999 IST on
 *                 (today IST + ADVANCE_BOOKING_DAYS): customers book up to
 *                 30 days ahead. Pickup is never in the past.
 *   2. DURATION — endAt − startAt ≤ MAX_RENTAL_DAYS × 24 h (the longest
 *                 single booking). For an extension, startAt is the booking's
 *                 original start, so the cap includes every extension. The
 *                 return may therefore fall past the advance window (a pickup
 *                 on day 30 can still take a 30-day package).
 *
 * Monthly bookings (an explicit plan chosen at the counter; stored as
 * Booking.rentalPeriodType = MONTHLY) are exempt from the length cap. Their
 * pickup must still be within the window, and their length must be between
 * MONTHLY_MIN_DAYS and MONTHLY_MAX_DAYS.
 *
 * The two meet at 30 days: a 30-day standard booking (the longest customer
 * package) and a 30-day monthly plan are both allowed. The standard one is
 * still a standard booking (stored as MULTI_DAY, 30-day extension cap); only
 * the plan chosen at the counter is MONTHLY (180-day cap).
 */

/** How far ahead a pickup can be booked (days from today, IST). */
export const ADVANCE_BOOKING_DAYS = 30;
/** Longest single standard booking, extensions included (days). */
export const MAX_RENTAL_DAYS = 30;
/**
 * @deprecated Ambiguous — was both the advance window and the length cap.
 * Now the length cap only; use MAX_RENTAL_DAYS or ADVANCE_BOOKING_DAYS.
 */
export const MAX_BOOKING_DAYS = MAX_RENTAL_DAYS;
export const MONTHLY_MIN_DAYS = 30;
export const MONTHLY_MAX_DAYS = 180;
/**
 * How long any booking may run once extended, measured from its pickup
 * (Dec 2026: a 30-day standard booking can keep extending, like the monthly
 * plan). New standard bookings are still at most MAX_RENTAL_DAYS long.
 */
export const EXTENSION_MAX_DAYS = MONTHLY_MAX_DAYS;
export const BOOKING_MAX_PERIOD_EXCEEDED = "BOOKING_MAX_PERIOD_EXCEEDED";

const IST_OFFSET_MS = 330 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export type BookingWindowReason = "WINDOW" | "DURATION" | "PICKUP_WINDOW" | "MONTHLY_LENGTH";

export type BookingWindowResult =
  | { ok: true; maxEndAt: Date }
  | {
      ok: false;
      code: typeof BOOKING_MAX_PERIOD_EXCEEDED;
      reason: BookingWindowReason;
      maxEndAt: Date;
      message: string;
    };

/** Latest allowed pickup: 23:59:59.999 IST on (today IST + days). */
export function bookingWindowEnd(now: Date = new Date(), days: number = ADVANCE_BOOKING_DAYS): Date {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const endIstAsUtc = Date.UTC(
    ist.getUTCFullYear(),
    ist.getUTCMonth(),
    ist.getUTCDate() + days,
    23,
    59,
    59,
    999,
  );
  return new Date(endIstAsUtc - IST_OFFSET_MS);
}

/** "16 Oct 2026" in IST, for messages. */
function istDateLabel(d: Date): string {
  const ist = new Date(d.getTime() + IST_OFFSET_MS);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${ist.getUTCDate()} ${months[ist.getUTCMonth()]} ${ist.getUTCFullYear()}`;
}

export interface BookingWindowInput {
  startAt: Date | string;
  endAt: Date | string;
  now?: Date;
  /** Explicit monthly plan (counter only). */
  monthly?: boolean;
}

/** Latest return of a standard booking starting at startAt: startAt + MAX_RENTAL_DAYS × 24 h. */
export function maxRentalEnd(startAt: Date | string): Date {
  return new Date(new Date(startAt).getTime() + MAX_RENTAL_DAYS * DAY_MS);
}

export function validateBookingWindow(input: BookingWindowInput): BookingWindowResult {
  const now = input.now ?? new Date();
  const startAt = new Date(input.startAt);
  const endAt = new Date(input.endAt);
  const pickupEnd = bookingWindowEnd(now);
  // maxEndAt = the latest allowed return (standard), or the latest pickup (monthly)
  const maxEndAt = input.monthly ? pickupEnd : maxRentalEnd(startAt);
  const fail = (reason: BookingWindowReason, message: string): BookingWindowResult => ({
    ok: false,
    code: BOOKING_MAX_PERIOD_EXCEEDED,
    reason,
    maxEndAt,
    message,
  });

  if (input.monthly) {
    if (startAt.getTime() > pickupEnd.getTime()) {
      return fail(
        "PICKUP_WINDOW",
        `Pickup must be on or before ${istDateLabel(pickupEnd)} (bookings open ${ADVANCE_BOOKING_DAYS} days ahead).`,
      );
    }
    const days = (endAt.getTime() - startAt.getTime()) / DAY_MS;
    if (days < MONTHLY_MIN_DAYS || days > MONTHLY_MAX_DAYS) {
      return fail(
        "MONTHLY_LENGTH",
        `A monthly rental must be between ${MONTHLY_MIN_DAYS} and ${MONTHLY_MAX_DAYS} days long.`,
      );
    }
    return { ok: true, maxEndAt };
  }

  if (startAt.getTime() > pickupEnd.getTime()) {
    return fail(
      "WINDOW",
      `Bookings open up to ${ADVANCE_BOOKING_DAYS} days ahead. Choose a pickup on or before ${istDateLabel(pickupEnd)}.`,
    );
  }
  if (endAt.getTime() - startAt.getTime() > MAX_RENTAL_DAYS * DAY_MS) {
    return fail("DURATION", `A booking can be at most ${MAX_RENTAL_DAYS} days long.`);
  }
  return { ok: true, maxEndAt };
}

/**
 * Extension check: the new end is validated against the booking's ORIGINAL
 * start, so chained extensions cannot exceed EXTENSION_MAX_DAYS (180) — for
 * standard and monthly bookings alike (Dec 2026: a 30-day standard booking
 * can keep extending past 30 days).
 */
export function validateExtensionWindow(input: {
  bookingStartAt: Date | string;
  newEndAt: Date | string;
  now?: Date;
  monthly?: boolean;
}): BookingWindowResult {
  const now = input.now ?? new Date();
  const startAt = new Date(input.bookingStartAt);
  const newEndAt = new Date(input.newEndAt);
  if (input.monthly) {
    const maxEndAt = new Date(startAt.getTime() + MONTHLY_MAX_DAYS * DAY_MS);
    if (newEndAt.getTime() > maxEndAt.getTime()) {
      return {
        ok: false,
        code: BOOKING_MAX_PERIOD_EXCEEDED,
        reason: "MONTHLY_LENGTH",
        maxEndAt,
        message: `A monthly rental can be at most ${MONTHLY_MAX_DAYS} days long.`,
      };
    }
    return { ok: true, maxEndAt };
  }
  void now; // the pickup has been fixed; only the length cap binds an extension
  const maxEndAt = new Date(startAt.getTime() + EXTENSION_MAX_DAYS * DAY_MS);
  if (newEndAt.getTime() > maxEndAt.getTime()) {
    return {
      ok: false,
      code: BOOKING_MAX_PERIOD_EXCEEDED,
      reason: "DURATION",
      maxEndAt,
      message: `This booking can be extended up to ${istDateLabel(maxEndAt)} (${EXTENSION_MAX_DAYS}-day limit).`,
    };
  }
  return { ok: true, maxEndAt };
}

// ── Customer packages (12 hours / whole days) ────────────────────────────────
/**
 * Customers book PACKAGES only: "12 hours", or "1 day" … "30 days" (whole
 * 24-hour blocks). The return is the pickup + the package length — customers
 * never pick a free return time, so odd lengths (e.g. 6 PM → 8 AM = 14 h) can't
 * be booked. Customer booking create refuses any other length with
 * BOOKING_PACKAGE_REQUIRED (±1 minute tolerance) — except the 12-hour package
 * held to closing on the pickup day (halfDayPackageReturn, client item 6).
 *
 * Customer self-extensions add +12 h or + N × 24 h (EXTENSION_PACKAGE_REQUIRED
 * otherwise). Fleet / Branch Manager walk-ins and extensions keep any length.
 */

export const HALF_DAY_PACKAGE_HOURS = 12;
export const DAY_PACKAGE_HOURS = 24;
/** Allowed slack between a requested length and a package length. */
export const PACKAGE_TOLERANCE_MS = 60 * 1000;

export const BOOKING_PACKAGE_REQUIRED = "BOOKING_PACKAGE_REQUIRED";
export const BOOKING_PACKAGE_REQUIRED_MESSAGE =
  "Bookings are 12 hours or whole days (24 hours each). Choose 12 hours or a number of days.";
export const EXTENSION_PACKAGE_REQUIRED = "EXTENSION_PACKAGE_REQUIRED";
export const EXTENSION_PACKAGE_REQUIRED_MESSAGE =
  "Extensions are 12 hours or whole days (24 hours each). Choose +12 hours or a number of days.";

export interface CustomerPackage {
  /** "12H" for the 12-hour package, "<N>D" for N days. */
  id: string;
  hours: number;
  /** Whole days, or null for the 12-hour package. */
  days: number | null;
  /** "12 hours", "1 day", "2 days" … */
  label: string;
}

/** Package length label: 12 → "12 hours", 24 → "1 day", 72 → "3 days". */
export function packageLabel(hours: number): string {
  if (hours === HALF_DAY_PACKAGE_HOURS) return "12 hours";
  if (hours > 0 && hours % DAY_PACKAGE_HOURS === 0) {
    const days = hours / DAY_PACKAGE_HOURS;
    return days === 1 ? "1 day" : `${days} days`;
  }
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

function makePackage(hours: number): CustomerPackage {
  const days = hours === HALF_DAY_PACKAGE_HOURS ? null : hours / DAY_PACKAGE_HOURS;
  return { id: days === null ? "12H" : `${days}D`, hours, days, label: packageLabel(hours) };
}

/** Every customer package, shortest first: 12 hours, 1 day … 30 days. */
export const CUSTOMER_PACKAGES: readonly CustomerPackage[] = [
  makePackage(HALF_DAY_PACKAGE_HOURS),
  ...Array.from({ length: MAX_RENTAL_DAYS }, (_, i) => makePackage((i + 1) * DAY_PACKAGE_HOURS)),
];

/** Allowed customer booking lengths in hours: 12, 24, 48 … 720. */
export const CUSTOMER_PACKAGE_HOURS: readonly number[] = CUSTOMER_PACKAGES.map((p) => p.hours);

/** Return of a package: pickup + its length (12 h or N × 24 h). */
export function customerPackageEnd(startAt: Date | string, pkg: CustomerPackage | number): Date {
  const hours = typeof pkg === "number" ? pkg : pkg.hours;
  return new Date(new Date(startAt).getTime() + hours * HOUR_MS);
}

/**
 * The package length (hours) a span matches — 12, or N × 24 with
 * 1 ≤ N ≤ maxDays — within PACKAGE_TOLERANCE_MS; null for any other length.
 */
export function matchPackageHours(
  startAt: Date | string,
  endAt: Date | string,
  maxDays: number = MAX_RENTAL_DAYS,
): number | null {
  const span = new Date(endAt).getTime() - new Date(startAt).getTime();
  if (!Number.isFinite(span) || span <= 0) return null;
  if (Math.abs(span - HALF_DAY_PACKAGE_HOURS * HOUR_MS) <= PACKAGE_TOLERANCE_MS) {
    return HALF_DAY_PACKAGE_HOURS;
  }
  const days = Math.round(span / DAY_MS);
  if (days >= 1 && days <= maxDays && Math.abs(span - days * DAY_MS) <= PACKAGE_TOLERANCE_MS) {
    return days * DAY_PACKAGE_HOURS;
  }
  return null;
}

/** The customer package a booking window is, or null (customer create refuses it). */
export function customerPackageFor(startAt: Date | string, endAt: Date | string): CustomerPackage | null {
  const hours = matchPackageHours(startAt, endAt);
  return hours === null ? null : makePackage(hours);
}

/** Customer booking create: exactly 12 h or N × 24 h (N = 1…30), ±1 minute. */
export function isCustomerPackageDuration(startAt: Date | string, endAt: Date | string): boolean {
  return matchPackageHours(startAt, endAt) !== null;
}

/**
 * Customer self-extension: the added time (current end → new end) is +12 h or
 * + N × 24 h, ±1 minute. How far it may reach is the extension window's job
 * (validateExtensionWindow — EXTENSION_MAX_DAYS from pickup).
 */
export function isExtensionPackageDuration(currentEndAt: Date | string, newEndAt: Date | string): boolean {
  return matchPackageHours(currentEndAt, newEndAt, Number.MAX_SAFE_INTEGER) !== null;
}

/**
 * Packages a customer can pick for a pickup, each with its return. A pickup
 * past the advance window (23:59 IST on today + ADVANCE_BOOKING_DAYS) gets
 * none; otherwise every package up to MAX_RENTAL_DAYS is listed. Office hours
 * are checked separately: a 12-hour return outside them is held to closing on
 * the pickup day (halfDayPackageReturn), while whole-day packages keep the
 * pickup's clock time. Pass that held return as `halfDayEndAt` so the 12-hour
 * package is listed with the return it really has.
 */
export function customerPackagesForPickup(
  startAt: Date | string,
  now: Date = new Date(),
  halfDayEndAt?: Date | null,
): Array<CustomerPackage & { endAt: Date }> {
  const start = new Date(startAt);
  if (start.getTime() > bookingWindowEnd(now).getTime()) return [];
  return CUSTOMER_PACKAGES.map((p) => ({
    ...p,
    endAt: p.hours === HALF_DAY_PACKAGE_HOURS && halfDayEndAt ? halfDayEndAt : customerPackageEnd(start, p),
  }));
}

// ── 12 hours from a late pickup (client item 6) ─────────────────────────────
/**
 * The 12-hour package stays bookable when pickup + 12 h would fall outside
 * office hours (after closing, past midnight, before opening, a closed day):
 * its return is then held to the branch's closing time on the pickup day —
 * "12 hours · return by 10:30 PM today" — as long as that still leaves
 * HALF_DAY_CLAMP_MIN_MINUTES after pickup. It is still the 12-hour package:
 * billed at the 12-hour price with the 12-hour free km, never by the hour,
 * and the customer can pick 1 day instead. Branch hours live in the schedule
 * validators (backend, web, mobile), which pass `returnAllowed` / `closingAt`.
 */
export const HALF_DAY_CLAMP_MIN_MINUTES = 60;

export interface HalfDayReturn {
  endAt: Date;
  /** true = held to closing on the pickup day (shorter than 12 h on the clock). */
  clamped: boolean;
}

/** The 12-hour package's return for a pickup, or null when only whole days fit. */
export function halfDayPackageReturn(
  startAt: Date | string,
  hours: {
    /** Does the branch take a return at this instant (open day, opening … closing + grace)? */
    returnAllowed: (at: Date) => boolean;
    /** Closing time on the pickup day; null on a closed day or with no hours (24-hour branch). */
    closingAt: Date | null;
  },
): HalfDayReturn | null {
  const start = new Date(startAt);
  const full = customerPackageEnd(start, HALF_DAY_PACKAGE_HOURS);
  if (hours.returnAllowed(full)) return { endAt: full, clamped: false };
  const closing = hours.closingAt?.getTime();
  if (
    closing !== undefined &&
    closing < full.getTime() &&
    closing - start.getTime() >= HALF_DAY_CLAMP_MIN_MINUTES * 60 * 1000
  ) {
    return { endAt: new Date(closing), clamped: true };
  }
  return null;
}

/** Is endAt the held-to-closing 12-hour return (±1 minute)? */
export function isClampedHalfDayReturn(half: HalfDayReturn | null, endAt: Date | string): boolean {
  return !!half?.clamped && Math.abs(new Date(endAt).getTime() - half.endAt.getTime()) <= PACKAGE_TOLERANCE_MS;
}

/**
 * What a customer can add to a booking ending at currentEndAt: +12 hours,
 * +1 day, +2 days … up to maxEndAt (the extension-eligibility response's
 * maxEndAt). Office hours are checked separately.
 */
export function extensionPackageOptions(
  currentEndAt: Date | string,
  maxEndAt: Date | string,
): Array<{ hours: number; label: string; newEndAt: Date }> {
  const from = new Date(currentEndAt).getTime();
  const max = new Date(maxEndAt).getTime();
  const options: Array<{ hours: number; label: string; newEndAt: Date }> = [];
  let hours = HALF_DAY_PACKAGE_HOURS;
  while (from + hours * HOUR_MS <= max) {
    options.push({ hours, label: packageLabel(hours), newEndAt: new Date(from + hours * HOUR_MS) });
    hours = hours === HALF_DAY_PACKAGE_HOURS ? DAY_PACKAGE_HOURS : hours + DAY_PACKAGE_HOURS;
  }
  return options;
}

// ── Late-evening same-day pickups (Oct 19 client rule) ──────────────────────
/**
 * Pickups normally run from opening to the LAST PICKUP (closing − the branch's
 * pickup cutoff, 30 min: 8:00 AM – 11:00 PM → last pickup 10:30 PM).
 * Exception for TODAY: once the last pickup has gone by and the branch hasn't
 * closed yet, a pickup from now up to closing is allowed (at 10:40 PM:
 * 10:45 PM … 11:00 PM). After closing, today takes no pickups at all — the
 * next opening is the first. Other days keep opening … last pickup.
 *
 * Pickers call it with graceMinutes 0; the server with
 * LATE_PICKUP_GRACE_MINUTES, so a request picked just before closing (or a
 * slot a few minutes old) still goes through. Opening / closed-day checks stay
 * with the schedule validators (backend, web, mobile), which call this only
 * when the pickup is on the same branch-local day as `now`.
 */
export const LATE_PICKUP_GRACE_MINUTES = 5;

/**
 * OK          — at or before the last pickup (the usual rule);
 * LATE_OK     — after the last pickup, up to closing, allowed tonight;
 * AFTER_LAST_PICKUP — after the last pickup and not allowed (too early in the
 *               evening to book it, already past, or after closing);
 * TODAY_CLOSED — the branch has closed for today: no same-day pickup.
 */
export type SameDayPickupStatus = "OK" | "LATE_OK" | "AFTER_LAST_PICKUP" | "TODAY_CLOSED";

/** Minutes are since branch-local midnight; pickup and now on the same branch-local day. */
export function sameDayPickupStatus(
  day: { lastPickupMin: number; closeMin: number },
  pickupMin: number,
  nowMin: number,
  graceMinutes: number = 0,
): SameDayPickupStatus {
  if (nowMin > day.closeMin + graceMinutes) return "TODAY_CLOSED";
  if (pickupMin <= day.lastPickupMin) return "OK";
  if (pickupMin > day.closeMin) return "AFTER_LAST_PICKUP";
  // The late window opens once the last pickup has gone by, from now on
  if (nowMin > day.lastPickupMin - graceMinutes && pickupMin >= nowMin - graceMinutes) return "LATE_OK";
  return "AFTER_LAST_PICKUP";
}

/** Branch-local (IST) day number of an instant — equal for two instants on the same IST calendar day. */
export function istDayNumber(d: Date | string): number {
  return Math.floor((new Date(d).getTime() + IST_OFFSET_MS) / DAY_MS);
}

/** Minutes since IST midnight of an instant (0 … 1439). */
export function istMinuteOfDay(d: Date | string): number {
  const t = new Date(d).getTime() + IST_OFFSET_MS;
  return Math.floor((((t % DAY_MS) + DAY_MS) % DAY_MS) / 60_000);
}

// ── Last return (client TODO 4, Nov 2026) ───────────────────────────────────
/**
 * Returns end at the LAST RETURN, closing − RETURN_CUTOFF_MINUTES (8:00 AM –
 * 11:00 PM → last return 10:30 PM, the same time as the last pickup). The
 * branch's return grace (Branch.graceMinutes, 0 by default) extends it.
 * No return time picker offers a later slot, and the server refuses one.
 *
 * One exception: a booking picked up in tonight's late window (after 10:30 PM,
 * up to closing) may return at that same clock time on a later day (a whole-day
 * package from a 10:45 PM pickup returns at 10:45 PM). Pass `pickupMin`, the
 * pickup's minute of the day, to allow it.
 * Mirrored in mobile/lib/bookingWindow.ts.
 */
export const RETURN_CUTOFF_MINUTES = 30;

/** Last return minute of a day without grace (closing − 30 min). */
export function lastReturnMinute(closeMin: number): number {
  return closeMin - RETURN_CUTOFF_MINUTES;
}

/** Latest minute a return is accepted that day (see RETURN_CUTOFF_MINUTES). */
export function returnWindowEndMinute(closeMin: number, graceMinutes: number, pickupMin?: number | null): number {
  const end = lastReturnMinute(closeMin) + graceMinutes;
  if (pickupMin == null) return end;
  return Math.max(end, Math.min(pickupMin, closeMin + graceMinutes));
}
