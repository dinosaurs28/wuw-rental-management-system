import { Alert } from 'react-native';

/**
 * 409 CUSTOMER_HAS_OVERDUE_RENTAL (Nov 30 2026) — a customer with an overdue
 * rental (picked up, past its return, drop not recorded) can't get a new
 * booking in the app or at the counter until it's returned or extended.
 * The server message says which vehicle and since when (customer: "return it
 * or ask the branch to extend it"; staff: "record its drop or extend / swap
 * that rental"). See apps/backend/src/services/booking/overdue-rental.service.ts.
 */
export const CUSTOMER_HAS_OVERDUE_RENTAL = 'CUSTOMER_HAS_OVERDUE_RENTAL';

export interface OverdueBookingInfo {
  publicId: string;
  vehicleRegNo: string;
  endAt: string;
}

export function isOverdueRentalError(err: any): boolean {
  return err?.response?.data?.code === CUSTOMER_HAS_OVERDUE_RENTAL;
}

export function overdueBooking(err: any): OverdueBookingInfo | null {
  if (!isOverdueRentalError(err)) return null;
  const b = err?.response?.data?.overdueBooking;
  return b && typeof b.publicId === 'string' ? (b as OverdueBookingInfo) : null;
}

/** Server message (+ the overdue booking ID when `withBookingId`), or null for other errors. */
export function overdueRentalErrorText(err: any, withBookingId = false): string | null {
  if (!isOverdueRentalError(err)) return null;
  const message: string =
    err?.response?.data?.message ??
    'A rental on this account is overdue. Return it (or ask the branch to extend it) before booking another vehicle.';
  const b = withBookingId ? overdueBooking(err) : null;
  return b ? `${message}\nOverdue booking ${b.publicId}` : message;
}

/** Shows the refusal and returns true, so callers can skip their generic alert. */
export function handleOverdueRental(err: any, onDismiss?: () => void): boolean {
  const text = overdueRentalErrorText(err, true);
  if (text == null) return false;
  Alert.alert('Overdue rental', text, [{ text: 'OK', onPress: onDismiss }]);
  return true;
}
