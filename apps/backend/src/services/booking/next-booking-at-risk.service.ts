import { prisma, type PaymentSessionStatus, type PaymentSessionType, type Prisma } from "@repo/database/client";
import {
  AT_RISK_WINDOW_MS,
  findAtRiskPairs,
  nextBookingCandidatesWhere,
  overdueOutWhere,
  type AtRiskPair,
} from "../../utils/booking/nextBookingAtRisk.js";

/**
 * Loads overdue rentals and the CONFIRMED bookings waiting for the same car,
 * and applies the pure rule (utils/booking/nextBookingAtRisk.ts). Shared by
 * the alert worker and the overdue-returns list.
 */

export interface LoadedOverdue {
  id: number;
  publicId: string;
  branchId: number;
  status: string;
  customerId: number;
  startAt: Date;
  endAt: Date;
  requiresManagerConfirmation: boolean;
  returnedAt: Date | null;
  vehicleIds: number[];
  vehicles: Array<{ id: number; make: string; model: string; regNo: string }>;
  /** For callers that skip a drop being settled (overdue-returns isLiveReturnSession). */
  activePaymentSession: {
    sessionType: PaymentSessionType;
    status: PaymentSessionStatus;
    expiresAt: Date | null;
    updatedAt: Date;
  } | null;
}

export interface LoadedNext {
  id: number;
  publicId: string;
  branchId: number;
  status: string;
  customerId: number;
  startAt: Date;
  deletedAt: Date | null;
  vehicleIds: number[];
  customerName: string | null;
}

export type LoadedAtRiskPair = AtRiskPair<LoadedOverdue, LoadedNext>;

/** The field added to each overdue-returns row (null when nothing is at risk). */
export interface NextBookingAtRisk {
  bookingPublicId: string;
  customerName: string | null;
  startAt: Date;
}

const vehicleSelect = { select: { vehicle: { select: { id: true, make: true, model: true, regNo: true } } } } as const;

export async function loadAtRiskPairs(
  now: Date,
  scope: { branchId?: number; overdueIds?: number[] } = {},
  windowMs = AT_RISK_WINDOW_MS,
): Promise<LoadedAtRiskPair[]> {
  if (scope.overdueIds && scope.overdueIds.length === 0) return [];
  const where: Prisma.BookingWhereInput = {
    ...overdueOutWhere(now),
    ...(scope.branchId !== undefined ? { branchId: scope.branchId } : {}),
    ...(scope.overdueIds ? { id: { in: scope.overdueIds } } : {}),
  };
  const overdueRows = await prisma.booking.findMany({
    where,
    select: {
      id: true,
      publicId: true,
      branchId: true,
      status: true,
      customerId: true,
      startAt: true,
      endAt: true,
      requiresManagerConfirmation: true,
      returnedAt: true,
      items: vehicleSelect,
      activePaymentSession: {
        select: { sessionType: true, status: true, expiresAt: true, updatedAt: true },
      },
    },
  });
  const overdue: LoadedOverdue[] = overdueRows.map(({ items, ...b }) => ({
    ...b,
    vehicleIds: items.map((i) => i.vehicle.id),
    vehicles: items.map((i) => i.vehicle),
  }));
  const vehicleIds = [...new Set(overdue.flatMap((o) => o.vehicleIds))];
  if (vehicleIds.length === 0) return [];

  const nextRows = await prisma.booking.findMany({
    where: nextBookingCandidatesWhere(vehicleIds, now, windowMs),
    select: {
      id: true,
      publicId: true,
      branchId: true,
      status: true,
      customerId: true,
      startAt: true,
      deletedAt: true,
      items: { select: { vehicleId: true } },
      customer: { select: { user: { select: { name: true } } } },
    },
  });
  const next: LoadedNext[] = nextRows.map(({ items, customer, ...b }) => ({
    ...b,
    vehicleIds: items.map((i) => i.vehicleId),
    customerName: customer?.user?.name ?? null,
  }));

  return findAtRiskPairs(overdue, next, now, windowMs);
}

/** Earliest at-risk next booking per overdue booking id. */
export async function nextBookingAtRiskLookup(
  overdueIds: number[],
  now: Date,
): Promise<Map<number, NextBookingAtRisk>> {
  const out = new Map<number, NextBookingAtRisk>();
  const pairs = await loadAtRiskPairs(now, { overdueIds });
  // Pairs come earliest-start first, so the first one per overdue booking wins.
  for (const pair of pairs) {
    if (out.has(pair.overdue.id)) continue;
    out.set(pair.overdue.id, {
      bookingPublicId: pair.next.publicId,
      customerName: pair.next.customerName,
      startAt: pair.next.startAt,
    });
  }
  return out;
}
