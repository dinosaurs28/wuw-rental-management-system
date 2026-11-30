/**
 * 409 CUSTOMER_HAS_OVERDUE_RENTAL (Nov 30 2026) — a customer with an overdue
 * rental (picked up, past its return, drop not recorded) can't get a new
 * booking until that rental's drop is recorded or it is extended / swapped.
 * The server message names the vehicle and since when; `overdueBooking` adds
 * the booking ID. See apps/backend/src/services/booking/overdue-rental.service.ts.
 */
export const CUSTOMER_HAS_OVERDUE_RENTAL = "CUSTOMER_HAS_OVERDUE_RENTAL";

export interface OverdueBookingInfo {
  publicId: string;
  vehicleRegNo: string;
  endAt: string;
}

type ApiErrorLike = {
  response?: { data?: { code?: unknown; overdueBooking?: unknown } };
};

export function isOverdueRentalError(err: unknown): boolean {
  return (err as ApiErrorLike | undefined)?.response?.data?.code === CUSTOMER_HAS_OVERDUE_RENTAL;
}

export function overdueBooking(err: unknown): OverdueBookingInfo | null {
  if (!isOverdueRentalError(err)) return null;
  const b = (err as ApiErrorLike).response?.data?.overdueBooking as OverdueBookingInfo | undefined;
  return b && typeof b.publicId === "string" ? b : null;
}

/** Sonner options naming the overdue booking, or undefined for other errors. */
export function overdueRentalToastOptions(err: unknown): { description: string; duration: number } | undefined {
  const b = overdueBooking(err);
  return b ? { description: `Overdue booking ${b.publicId} · ${b.vehicleRegNo}`, duration: 12000 } : undefined;
}
