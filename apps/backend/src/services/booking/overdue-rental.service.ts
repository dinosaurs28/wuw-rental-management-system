/**
 * No new booking while a rental is overdue (client, Nov 30 2026).
 *
 * A customer who kept a car past its return (no extension) booked a different
 * car in the app for the next morning while still holding the overdue one; the
 * overdue car's next customer was left without a car. Now a customer with an
 * OVERDUE rental can't get a new booking — online or at the counter — until it
 * is returned (its drop recorded) or extended.
 *
 * Overdue = a booking of the same customer (customerId) that is PICKED_UP, its
 * endAt is in the past, and its drop is not recorded (isDropRecorded false —
 * DROP_NOT_RECORDED_WHERE). A rental that is out but not yet due doesn't block
 * (the DL rule still limits one car + one scooter per licence).
 *
 * Checked at customer create (POST /api/public/vehicles/booking) and staff
 * walk-in create (POST /api/employee/booking/create), up front and again inside
 * the create transaction. Extending or swapping the overdue rental are not new
 * bookings and are never checked. A hold already made can still be paid and
 * confirmed (the money is taken by then; holds last minutes).
 *
 * Refusal: 409 { success:false, code: CUSTOMER_HAS_OVERDUE_RENTAL, message,
 * overdueBooking: { publicId, vehicleRegNo, endAt } }. Old builds show `message`.
 */
import { prisma, BookingStatus } from "@repo/database/client";
import type { Prisma } from "@repo/database/client";
import { DateTime } from "luxon";
import { StatusCode } from "../../types/statusCode.js";
import { DROP_NOT_RECORDED_WHERE } from "../../utils/availability/vehicleEligibility.js";

type Db = Prisma.TransactionClient | typeof prisma;

export const CUSTOMER_HAS_OVERDUE_RENTAL = "CUSTOMER_HAS_OVERDUE_RENTAL" as const;

/** Who reads the refusal. */
export type OverdueAudience = "customer" | "staff";

export interface OverdueBookingInfo {
  publicId: string;
  /** Registration number(s) of the vehicle(s) still out, comma-separated. */
  vehicleRegNo: string;
  /** ISO time the rental was due back. */
  endAt: string;
}

/** "29 Nov 2026, 4:30 PM" in IST. */
export const formatIstTime = (d: Date) =>
  DateTime.fromJSDate(d).setZone("Asia/Kolkata").toFormat("d LLL yyyy, h:mm a");

/**
 * Pure rule: is this booking an overdue rental at `now`? PICKED_UP, due back
 * before now, and the drop not recorded.
 */
export function isOverdueRental(
  b: { status: string; endAt: Date; requiresManagerConfirmation?: boolean | null; returnedAt?: Date | null },
  now: Date,
): boolean {
  if (b.status !== BookingStatus.PICKED_UP) return false;
  if (b.endAt.getTime() >= now.getTime()) return false;
  const dropRecorded = b.requiresManagerConfirmation === true && b.returnedAt != null;
  return !dropRecorded;
}

/** The Prisma filter for a customer's overdue rentals (mirrors isOverdueRental). */
export function overdueRentalWhere(customerId: number, now: Date): Prisma.BookingWhereInput {
  return {
    customerId,
    status: BookingStatus.PICKED_UP,
    endAt: { lt: now },
    ...DROP_NOT_RECORDED_WHERE,
  };
}

export function overdueCustomerMessage(regNo: string, vehicleName: string, endAt: Date): string {
  const vehicle = vehicleName ? `${regNo} (${vehicleName})` : regNo;
  return `You still have ${vehicle} from a rental that was due back ${formatIstTime(endAt)}. Return it (or ask the branch to extend it) before booking another vehicle.`;
}

export function overdueStaffMessage(customerName: string, regNo: string, endAt: Date): string {
  const who = customerName.trim() || "This customer";
  return `${who} still has ${regNo} overdue since ${formatIstTime(endAt)}. Record its drop or extend/swap that rental instead of creating a new booking.`;
}

export class OverdueRentalError extends Error {
  readonly code = CUSTOMER_HAS_OVERDUE_RENTAL;
  readonly status = StatusCode.CONFLICT;

  constructor(
    public readonly overdueBooking: OverdueBookingInfo,
    public readonly vehicleName: string,
    public readonly customerName: string,
  ) {
    super(overdueStaffMessage(customerName, overdueBooking.vehicleRegNo, new Date(overdueBooking.endAt)));
    this.name = "OverdueRentalError";
  }

  customerMessage(): string {
    return overdueCustomerMessage(this.overdueBooking.vehicleRegNo, this.vehicleName, new Date(this.overdueBooking.endAt));
  }

  /** `{ success:false, code, message, overdueBooking }` — the booking is the customer's own, so both get it. */
  toJSON(audience: OverdueAudience = "staff") {
    return {
      success: false as const,
      code: this.code,
      message: audience === "customer" ? this.customerMessage() : this.message,
      overdueBooking: this.overdueBooking,
    };
  }
}

/** The customer's longest-overdue rental as a refusal, or null when none. */
export async function findOverdueRental(
  customerId: number,
  db: Db = prisma,
  now: Date = new Date(),
): Promise<OverdueRentalError | null> {
  const row = await db.booking.findFirst({
    where: overdueRentalWhere(customerId, now),
    orderBy: { endAt: "asc" },
    select: {
      publicId: true,
      endAt: true,
      customer: { select: { user: { select: { name: true } } } },
      items: {
        orderBy: { id: "asc" },
        select: { vehicle: { select: { make: true, model: true, regNo: true } } },
      },
    },
  });
  if (!row) return null;
  const vehicles = row.items.map((i) => i.vehicle);
  const regNo = vehicles.map((v) => v.regNo).join(", ") || "a vehicle";
  const vehicleName = vehicles.map((v) => `${v.make} ${v.model}`.trim()).join(", ");
  return new OverdueRentalError(
    { publicId: row.publicId, vehicleRegNo: regNo, endAt: row.endAt.toISOString() },
    vehicleName,
    row.customer?.user?.name ?? "",
  );
}

/**
 * Throws OverdueRentalError when the customer has an overdue rental. Call up
 * front and again inside the create transaction (pass `tx`), so a rental that
 * became overdue in between is caught before the booking is written.
 */
export async function assertNoOverdueRental(customerId: number, db: Db = prisma, now?: Date): Promise<void> {
  const overdue = await findOverdueRental(customerId, db, now);
  if (overdue) throw overdue;
}
