/**
 * Late return — the automatic charge for a vehicle dropped after booking.endAt
 * without a formal extension.
 *
 *   charge = priceLateHours(floor(late minutes left after grace / 60)) — by the
 *   hour, then the vehicle's 12-hour / 24-hour package prices (late-return-price.ts)
 *
 * Whole hours only, rounded DOWN (client, Oct 17 2026): 1 h 30 min → 1 hr,
 * 2 h 59 min → 2 hr, under an hour → nothing (status UNDER_ONE_HOUR).
 *
 * It is an EXTRA_TIME line billed at face value with NO GST — a recovery
 * charge (item 8, Oct 3 2026; it used to carry the branch GST). Lateness is
 * measured from booking.endAt, which already carries any committed extension,
 * so extending at the counter before the drop replaces the late charge.
 *
 * Grace follows the booking's frozen charge config (falling back to the live
 * branch config, then the system defaults):
 *   - grace policy off → no grace
 *   - AUTOMATIC        → graceMinutes always deducted
 *   - MANUAL           → deducted only when staff tick "Apply grace"
 *
 * Used by the drop bill (return session compute), the legacy CompleteReturn and
 * the employee booking detail preview — one formula for all three.
 */
import { prisma } from "@repo/database/client";
import type { GraceType } from "@repo/database/client";
import Decimal from "decimal.js";
import {
  DEFAULT_FROZEN_CHARGE_CONFIG,
  type FrozenChargeConfig,
} from "../../types/charge-engine.types.js";
import type { TxClient } from "../payment/paymentSession.service.js";
import { LATE_PRICING_SELECT, latePackagePrices, priceLateHours } from "./late-return-price.js";

export interface LateReturnPolicy {
  extraTimeEnabled: boolean;
  gracePolicyEnabled: boolean;
  graceType: GraceType;
  graceMinutes: number;
  /** Per-hour rate of the booking's current vehicle; null when no pricing is configured. */
  extraHourRate: Decimal | null;
  /** Its 12-hour / 24-hour package prices (GST-inclusive); null / absent = not set, or a bill from before they counted. */
  price12Hour?: Decimal | null;
  price24Hour?: Decimal | null;
}

/**
 *  - ON_TIME           returned at or before endAt
 *  - WITHIN_GRACE      late, but the grace applied covers it
 *  - UNDER_ONE_HOUR    late past any grace, but by less than one whole hour — nothing billed
 *  - CHARGED           billed (amount may be ₹0 if the rate is ₹0)
 *  - WAIVED            staff waived it with a reason
 *  - DISABLED          the branch has extra-time charges turned off
 *  - RATE_UNAVAILABLE  late, but the vehicle has no extra-hour rate configured
 */
export type LateReturnStatus =
  | "ON_TIME"
  | "WITHIN_GRACE"
  | "UNDER_ONE_HOUR"
  | "CHARGED"
  | "WAIVED"
  | "DISABLED"
  | "RATE_UNAVAILABLE";

export interface LateReturnCharge {
  dueAt: Date;
  returnedAt: Date;
  /** Whole minutes after dueAt (0 when on time). */
  lateMinutes: number;
  /** The policy's grace minutes (whether or not they were applied). */
  graceMinutes: number;
  graceApplied: boolean;
  /** Late minutes left after grace. */
  chargeableMinutes: number;
  /** floor(chargeableMinutes / 60) — whole hours only */
  hours: number;
  rate: Decimal | null;
  price12Hour: Decimal | null;
  price24Hour: Decimal | null;
  /** How the hours were priced, e.g. "12 hours ₹300.00 + 2 hr × ₹100.00/hr"; null when no whole hour or no rate */
  breakdown: string | null;
  /** Amount billed (priceLateHours) when CHARGED, else 0. */
  amount: Decimal;
  /** Pre-GST amount staff waived (status WAIVED), else 0. */
  waivedAmount: Decimal;
  status: LateReturnStatus;
  extraTimeEnabled: boolean;
  gracePolicyEnabled: boolean;
  graceType: GraceType;
}

/** Late, chargeable, not waived — but the vehicle has no extra-hour rate to bill with. */
export class LateReturnRateUnavailableError extends Error {
  code = "LATE_RATE_UNAVAILABLE";
  constructor() {
    super(
      "The vehicle's extra-hour rate isn't set up, so the late return can't be billed. Set the vehicle's pricing, or waive the late charge with a reason.",
    );
    this.name = "LateReturnRateUnavailableError";
  }
}

/**
 * Policy for a booking (internal Booking.id): extra-time switch and grace from
 * frozenChargeConfig ?? BranchChargeConfig ?? defaults; the rate from the current
 * vehicle's custom pricing (when enabled) else the branch category defaults —
 * the same sources the pricing engine reads.
 */
export async function resolveLateReturnPolicy(bookingId: number, tx?: TxClient): Promise<LateReturnPolicy> {
  const db = tx ?? prisma;
  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    select: {
      branchId: true,
      frozenChargeConfig: true,
      branch: {
        select: {
          chargeConfig: {
            select: { extraTimeEnabled: true, gracePolicyEnabled: true, graceType: true, graceMinutes: true },
          },
        },
      },
      items: {
        orderBy: { id: "asc" },
        take: 1,
        select: {
          vehicle: {
            select: {
              categoryId: true,
              customPricing: { select: { enabled: true, ...LATE_PRICING_SELECT } },
            },
          },
        },
      },
    },
  });
  if (!booking) throw new Error("Booking not found");

  const frozen = (booking.frozenChargeConfig ?? null) as Partial<FrozenChargeConfig> | null;
  const live = booking.branch.chargeConfig;
  const pick = <K extends keyof FrozenChargeConfig>(key: K): FrozenChargeConfig[K] =>
    (frozen?.[key] ?? (live as Partial<FrozenChargeConfig> | null)?.[key] ?? DEFAULT_FROZEN_CHARGE_CONFIG[key]) as FrozenChargeConfig[K];

  let extraHourRate: Decimal | null = null;
  let packages: ReturnType<typeof latePackagePrices> = { price12Hour: null, price24Hour: null };
  const vehicle = booking.items[0]?.vehicle;
  if (vehicle?.customPricing?.enabled) {
    extraHourRate = new Decimal(vehicle.customPricing.extraHourRate.toString());
    packages = latePackagePrices(vehicle.customPricing);
  } else if (vehicle) {
    const defaults = await db.branchPricingDefaults.findUnique({
      where: { branchId_categoryId: { branchId: booking.branchId, categoryId: vehicle.categoryId } },
      select: LATE_PRICING_SELECT,
    });
    if (defaults) {
      extraHourRate = new Decimal(defaults.extraHourRate.toString());
      packages = latePackagePrices(defaults);
    }
  }

  return {
    extraTimeEnabled: Boolean(pick("extraTimeEnabled")),
    gracePolicyEnabled: Boolean(pick("gracePolicyEnabled")),
    graceType: pick("graceType"),
    graceMinutes: Math.max(0, Number(pick("graceMinutes")) || 0),
    extraHourRate,
    ...packages,
  };
}

/**
 * Pure late-return maths. `applyGrace` only matters for MANUAL grace; `waive`
 * drops a charge that would otherwise be billed (the caller records the reason).
 */
export function calculateLateReturnCharge(
  dueAt: Date,
  returnedAt: Date,
  policy: LateReturnPolicy,
  opts: { applyGrace?: boolean; waive?: boolean } = {},
): LateReturnCharge {
  const lateMinutes = Math.max(0, Math.floor((returnedAt.getTime() - dueAt.getTime()) / 60_000));
  const graceApplied =
    lateMinutes > 0 &&
    policy.gracePolicyEnabled &&
    policy.graceMinutes > 0 &&
    (policy.graceType === "AUTOMATIC" || opts.applyGrace === true);
  const chargeableMinutes = Math.max(0, lateMinutes - (graceApplied ? policy.graceMinutes : 0));
  // Whole hours only, rounded down: a part hour is never billed
  const hours = Math.floor(chargeableMinutes / 60);
  const priced = policy.extraHourRate && hours > 0
    ? priceLateHours(hours, {
        extraHourRate: policy.extraHourRate,
        price12Hour: policy.price12Hour,
        price24Hour: policy.price24Hour,
      })
    : null;
  const fullAmount = priced?.amount ?? new Decimal(0);

  let status: LateReturnStatus;
  if (lateMinutes === 0) status = "ON_TIME";
  else if (chargeableMinutes === 0) status = "WITHIN_GRACE";
  else if (!policy.extraTimeEnabled) status = "DISABLED";
  else if (hours === 0) status = "UNDER_ONE_HOUR";
  else if (opts.waive) status = "WAIVED";
  else if (policy.extraHourRate == null) status = "RATE_UNAVAILABLE";
  else status = "CHARGED";

  return {
    dueAt,
    returnedAt,
    lateMinutes,
    graceMinutes: policy.graceMinutes,
    graceApplied,
    chargeableMinutes,
    hours,
    rate: policy.extraHourRate,
    price12Hour: policy.price12Hour ?? null,
    price24Hour: policy.price24Hour ?? null,
    breakdown: priced?.breakdown ?? null,
    amount: status === "CHARGED" ? fullAmount : new Decimal(0),
    waivedAmount: status === "WAIVED" ? fullAmount : new Decimal(0),
    status,
    extraTimeEnabled: policy.extraTimeEnabled,
    gracePolicyEnabled: policy.gracePolicyEnabled,
    graceType: policy.graceType,
  };
}

/** Ledger / charge line label, e.g. "Late return 14 hr: 12 hours ₹1100.00 + 2 hr × ₹100.00/hr (due 01 Oct, 06:05 pm)". */
export function lateReturnLabel(charge: LateReturnCharge): string {
  const due = charge.dueAt.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
  const plain = `${charge.hours} hr × ₹${(charge.rate ?? new Decimal(0)).toFixed(2)}/hr`;
  const how = charge.breakdown ?? plain;
  return `Late return${how === plain ? "" : ` ${charge.hours} hr`}: ${how} (due ${due})`;
}

/** JSON shape sent to clients and stored in RETURN session metadata (Decimals as strings). */
export function serializeLateReturn(
  charge: LateReturnCharge,
  gst?: { cgst: Decimal; sgst: Decimal; gst: Decimal; rate: Decimal } | null,
  waiver?: { reason: string } | null,
) {
  const gstAmount = gst?.gst ?? new Decimal(0);
  return {
    dueAt: charge.dueAt.toISOString(),
    returnedAt: charge.returnedAt.toISOString(),
    lateMinutes: charge.lateMinutes,
    graceMinutes: charge.graceMinutes,
    graceApplied: charge.graceApplied,
    gracePolicyEnabled: charge.gracePolicyEnabled,
    graceType: charge.graceType,
    extraTimeEnabled: charge.extraTimeEnabled,
    chargeableMinutes: charge.chargeableMinutes,
    hours: charge.hours,
    rate: charge.rate ? charge.rate.toFixed(2) : null,
    // The package prices it was worked out with: a later edit bills by the same (billedLatePolicy)
    price12Hour: charge.price12Hour ? charge.price12Hour.toFixed(2) : null,
    price24Hour: charge.price24Hour ? charge.price24Hour.toFixed(2) : null,
    breakdown: charge.breakdown,
    status: charge.status,
    taxable: charge.amount.toFixed(2),
    cgst: (gst?.cgst ?? new Decimal(0)).toFixed(2),
    sgst: (gst?.sgst ?? new Decimal(0)).toFixed(2),
    gst: gstAmount.toFixed(2),
    gstRate: gst ? gst.rate.toFixed(2) : null,
    total: charge.amount.plus(gstAmount).toFixed(2),
    waived: charge.status === "WAIVED",
    waivedAmount: charge.waivedAmount.toFixed(2),
    waiverReason: charge.status === "WAIVED" ? waiver?.reason ?? null : null,
  };
}

export type SerializedLateReturn = ReturnType<typeof serializeLateReturn>;
