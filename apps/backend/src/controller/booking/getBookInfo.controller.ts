import { Request, Response } from "express";
import { StatusCode } from "../../types/statusCode.js";
import { prisma } from "@repo/database/client";
import { bookingSummarySchema } from "@repo/schemas";
import { redis } from "../../lib/redisconfig.js";
import {
  getUnavailableVehicleIds,
  lockAndFindBlockedVehicleIds,
} from "../../utils/availability/availabilityBatch.js";
import { listableVehicleWhere } from "../../utils/availability/vehicleEligibility.js";
import {
  checkCustomerTypeClassLimits,
  checkCustomerTypeClassLimitsInTx,
  type VehicleWithTypeClass,
} from "../../utils/booking/customerTypeClassLimits.js";
import {
  validateBookingSchedule,
  buildScheduleErrorMessage,
  isClampedHalfDay,
  loadBranchScheduleConfig,
  type BranchScheduleConfig,
} from "../../utils/booking/branchScheduleValidator.js";
import { invalidateVehicleAvailability, invalidateGroupListingCache } from "../../utils/cache/vehicleCacheKeys.js";
import { createRazorpayOrder } from "../../services/payment/razorpay.service.js";
import { createID } from "../../utils/nanoID.js";
import jwt from "jsonwebtoken";
import { TimezoneService } from "../../services/timezone/timezone.service.js";
import {
  PricingEngineService,
  InclGstTotals,
  rentInclGstFields,
} from "../../services/pricing/pricing-engine.service.js";
import { DurationCalculatorService } from "../../services/pricing/duration-calculator.service.js";
import { getBatchListingPrices } from "../../utils/pricing/batchListingPrice.js";
import { unionSpecialRules, type SpecialRule } from "../../utils/pricing/specialDateRule.js";
import { chargeConfigService } from "../../services/charges/charge-config.service.js";
import Decimal from "decimal.js";
import {
  getBranchGstRatesCached,
  isGstRuleMissing,
  GST_RULE_MISSING,
  GST_RULE_MISSING_MESSAGE,
} from "../../services/tax/gst.service.js";
import { assertBookingWindow, BookingWindowError } from "../../utils/booking/bookingWindow.js";
import { standardRentalPeriodType } from "../../utils/booking/rentalPeriod.js";
import { RentalPeriodType as StoredRentalPeriodType } from "@repo/database/client";
import {
  CUSTOMER_MONTHLY_LENGTH,
  CUSTOMER_MONTHLY_LENGTH_MESSAGE,
  MONTHLY_COUPON_NOT_ALLOWED,
  MONTHLY_COUPON_NOT_ALLOWED_MESSAGE,
  MONTHLY_PRICE_NOT_SET,
  MONTHLY_PRICE_NOT_SET_MESSAGE,
} from "@repo/schemas";
import {
  hasVehicleMonthlyPrice,
  isCustomerMonthlyLength,
  MONTHLY_PRICING_SELECT,
} from "../../utils/pricing/monthlyPlan.js";
import {
  MAX_RENTAL_DAYS,
  isCustomerPackageDuration,
  BOOKING_PACKAGE_REQUIRED,
  BOOKING_PACKAGE_REQUIRED_MESSAGE,
} from "@repo/schemas";
import { pickGroupRepresentative } from "../../utils/booking/groupRepresentative.js";
import {
  getCustomerPaymentMode,
  resolvePaymentOptions,
  resolveEffectiveFlow,
  checkCustomerCouponPlan,
  type PaymentFlow,
} from "../../services/payment/payment-flow.service.js";
import { couponValidationService, normalizeCouponCode } from "../../services/discount/coupon-validation.service.js";
import {
  assertDlFree,
  lockAndAssertDlFree,
  DlInUseError,
  resolveTypeClasses,
} from "../../services/booking/dl-in-use.service.js";
import { assertNoOverdueRental, OverdueRentalError } from "../../services/booking/overdue-rental.service.js";
import {
  assertKycPhotosOnFile,
  bookingDlKycFileId,
  DlPhotosRequiredError,
} from "../../services/booking/dl-photos.service.js";

const pricingEngine = new PricingEngineService();

/** A coupon the booking can't use any more — answered as 422 { couponRejected: true }. */
class CouponRejectedError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "CouponRejectedError";
  }
}

/** Order details the client needs to open Razorpay Checkout. */
type RazorpayCheckoutPayload = {
  orderId: string;
  keyId: string;
  amount: number;
  amountInRupees: number;
  currency: string;
};

function normalizeStr(s: string): string {
  return s.trim().replace(/\s+/g, " ").toUpperCase();
}

function dailyPriceToPaise(price: number): number {
  return Math.round(Number(price || 0) * 100);
}

function parseGroupKey(groupKey: string): {
  make: string;
  model: string;
  categoryId: number;
  branchId: number;
  dailyPricePaise?: number;
} | null {
  const idx = groupKey.indexOf("__");
  if (idx === -1) return null;
  const rest1 = groupKey.slice(idx + 2);
  const idx2 = rest1.indexOf("__");
  if (idx2 === -1) return null;
  const rest2 = rest1.slice(idx2 + 2);
  const idx3 = rest2.indexOf("__");
  if (idx3 === -1) return null;

  const make = groupKey.slice(0, idx);
  const model = rest1.slice(0, idx2);
  const categoryId = parseInt(rest2.slice(0, idx3), 10);

  const branchAndMaybePrice = rest2.slice(idx3 + 2);
  const idx4 = branchAndMaybePrice.indexOf("__");
  const branchRaw = idx4 === -1 ? branchAndMaybePrice : branchAndMaybePrice.slice(0, idx4);
  const branchId = parseInt(branchRaw, 10);

  if (isNaN(categoryId) || isNaN(branchId)) return null;

  if (idx4 === -1) {
    return { make, model, categoryId, branchId };
  }

  const suffix = branchAndMaybePrice.slice(idx4 + 2);
  if (!suffix.startsWith("D")) return null;
  const dailyPricePaise = parseInt(suffix.slice(1), 10);
  if (isNaN(dailyPricePaise)) return null;

  return { make, model, categoryId, branchId, dailyPricePaise };
}

/**
 * Atomically resolves a groupKey to the best available vehicle within a Prisma transaction.
 * The candidates are locked and re-checked (lockAndFindBlockedVehicleIds: blocking
 * bookings with the 3 h turnaround, overdue rentals, a hand-set Out for Rental,
 * other checkouts' live HOLD rows) — Redis holds are checked outside. Listable
 * units only (vehicleEligibility).
 * Selects the lowest-odometer candidate to distribute fleet wear evenly, trying
 * the pre-priced representative (preferredVehicleId) first so the unit booked
 * is the one whose price and advance were quoted.
 */
async function resolveVehicleFromGroup(
  groupKey: string,
  startDate: Date,
  endDate: Date,
  startDateDt: any,
  endDateDt: any,
  tx: typeof prisma,
  preferredVehicleId?: number,
  /** Customer monthly booking: only units with their own monthly price */
  monthlyOnly = false,
): Promise<NonNullable<Awaited<ReturnType<typeof prisma.vehicle.findFirst>>>> {
  const parsed = parseGroupKey(groupKey);
  if (!parsed) throw Object.assign(new Error("Invalid groupKey format"), { code: "INVALID_GROUP_KEY", status: 400 });

  const { make, model, categoryId, branchId, dailyPricePaise } = parsed;

  const branchVehicles = await tx.vehicle.findMany({
    where: { categoryId, branchId, ...listableVehicleWhere() },
    include: {
      category: true,
      branch: { include: { pricingSetting: true } },
      pricingOverride: true,
      customPricing: true,
    },
    orderBy: [{ odo: "asc" }, { id: "asc" }],
  });

  const targetMake = normalizeStr(make);
  const targetModel = normalizeStr(model);
  let candidates = branchVehicles.filter(
    (v) =>
      normalizeStr(v.make) === targetMake &&
      normalizeStr(v.model) === targetModel &&
      (!monthlyOnly || hasVehicleMonthlyPrice(v.customPricing)),
  );

  if (dailyPricePaise != null && candidates.length > 0) {
    const durationInfo = DurationCalculatorService.calculate(startDateDt, endDateDt);
    const listingPriceMap = await getBatchListingPrices(
      candidates,
      durationInfo,
      { startAt: TimezoneService.toPrisma(startDateDt), endAt: TimezoneService.toPrisma(endDateDt) },
      monthlyOnly ? { monthlyPlan: true } : undefined,
    );
    candidates = candidates.filter(
      (v) => dailyPriceToPaise(Number(listingPriceMap.get(v.id)?.finalPrice ?? 0)) === dailyPricePaise,
    );
  }

  candidates = candidates
    // The quoted unit first, then cars at the branch before ones still out (stable: odometer order)
    .sort(
      (a, b) =>
        Number(b.id === preferredVehicleId) - Number(a.id === preferredVehicleId) ||
        Number(b.status === "AVAILABLE") - Number(a.status === "AVAILABLE"),
    )
    .slice(0, 10);

  if (candidates.length === 0) {
    throw Object.assign(new Error("No vehicles available for this group"), { code: "NO_VEHICLE_AVAILABLE", status: 409 });
  }

  const blocked = await lockAndFindBlockedVehicleIds(tx, candidates.map((c) => c.id), startDate, endDate, { branchId });
  const free = candidates.find((c) => !blocked.has(c.id));
  if (free) return free as any;

  throw Object.assign(new Error("All vehicles in this group are booked for the selected dates"), { code: "NO_VEHICLE_AVAILABLE", status: 409 });
}

export const createBookingSummary = async (req: Request, res: Response) => {
  try {
    const parsed = bookingSummarySchema.safeParse(req.body);
    const customerpubId = req.public_Id;
    if (!parsed.success) {
      return res.status(StatusCode.BAD_REQUEST).json({
        message: "Invalid request data",
        errors: parsed.error.flatten(),
      });
    }
    const userData = await prisma.user.findUnique({
      where: {
        publicId: customerpubId,
      },
      select: {
        id: true,
        customerProfile: {
          select: {
            id: true,
          },
        },
      },
    });
    if (!userData?.customerProfile) {
      return res.status(StatusCode.BAD_REQUEST).json({
        message: "Customer doesnt Exists",
      });
    }
    const { vehicles, groupKeys, start, end, file_public_id, payment_flow, couponCode } = parsed.data;
    const customerId = userData.customerProfile.id;
    // Customer monthly booking (Oct 23 2026): exactly 30 days at each vehicle's
    // own monthly price, saved as rentalPeriodType MONTHLY like the counter plan.
    // Absent / STANDARD (old builds) = the daily flow below, unchanged.
    const monthly = parsed.data.plan === "MONTHLY";
    if (monthly && couponCode) {
      // The counter monthly plan takes no coupon; neither does the customer one
      return res.status(StatusCode.UNPROCESSABLE_ENTITY).json({
        success: false,
        code: MONTHLY_COUPON_NOT_ALLOWED,
        message: MONTHLY_COUPON_NOT_ALLOWED_MESSAGE,
        couponRejected: true,
      });
    }
    // KYC picture: when sent it must be one of the caller's own documents. The
    // booking keeps the customer's DL photo either way (DL photos gate below).
    let kycFile: { id: number } | null = null;
    if (file_public_id) {
      const sentKycFile = await prisma.fileObject.findUnique({
        where: { publicId: file_public_id },
        select: { id: true, customerKycs: { select: { type: true, customer: { select: { userId: true } } } } },
      });

      if (!sentKycFile) {
        return res.status(StatusCode.BAD_REQUEST).json({ message: "Invalid KYC document" });
      }

      // The file must be one of the caller's own KYC documents: a file that isn't
      // linked to any KYC row (e.g. a pickup photo) is rejected too.
      const kycOwners = (sentKycFile.customerKycs ?? []).map((k) => k.customer?.userId);
      if (kycOwners.length === 0) {
        return res.status(StatusCode.BAD_REQUEST).json({
          success: false,
          code: "KYC_DOCUMENT_INVALID",
          message: "Invalid KYC document. Select one of your uploaded KYC documents.",
        });
      }
      if (!kycOwners.includes(userData.id)) {
        return res.status(StatusCode.FORBIDDEN).json({
          success: false,
          code: "KYC_NOT_OWNED",
          message: "KYC document does not belong to your account",
        });
      }
      // PAN is no longer accepted: an older PAN upload (old app builds still
      // offer it) is left off the booking instead of failing the checkout.
      if (!sentKycFile.customerKycs.every((k) => k.type === "PAN")) {
        kycFile = { id: sentKycFile.id };
      }
    }
    // ── Driving licence (Oct 17 2026) and Aadhaar (Oct 25 2026) photos are
    // compulsory: FRONT + BACK of each on file, not rejected — 422
    // DL_PHOTOS_REQUIRED / AADHAAR_PHOTOS_REQUIRED otherwise. The booking's KYC
    // reference is the DL photo sent, else the DL front (auto-attached).
    const dlPhotos = await assertKycPhotosOnFile(customerId, "customer");
    kycFile = { id: bookingDlKycFileId(dlPhotos, kycFile?.id) };
    const startDateDt = TimezoneService.parseISO(start);
    const endDateDt = TimezoneService.parseISO(end);

    if (!startDateDt.isValid || !endDateDt.isValid) {
      return res.status(StatusCode.BAD_REQUEST).json({
        message: "Invalid start or end date format",
      });
    }

    const startDate = TimezoneService.toPrisma(startDateDt);
    const endDate = TimezoneService.toPrisma(endDateDt);

    if (endDate <= startDate) {
      return res.status(StatusCode.BAD_REQUEST).json({
        message: "End date must be after start date",
      });
    }

    const nowDt = TimezoneService.getCurrentTime();
    // Compare only the date portion, not the exact time
    // This allows same-day bookings even if the time has passed
    const startDateOnly = TimezoneService.startOfDay(startDateDt);
    const todayOnly = TimezoneService.startOfDay(nowDt);

    if (startDateOnly < todayOnly) {
      return res.status(StatusCode.BAD_REQUEST).json({
        message: "Start date cannot be in the past",
      });
    }

    // ── Customer monthly booking: exactly 30 × 24 h (the counter plan's 30–180 is staff-only) ──
    if (monthly && !isCustomerMonthlyLength(startDate, endDate)) {
      return res.status(StatusCode.BAD_REQUEST).json({
        success: false,
        code: CUSTOMER_MONTHLY_LENGTH,
        message: CUSTOMER_MONTHLY_LENGTH_MESSAGE,
      });
    }

    // ── Booking window (#15): pickup ≤ 30 days ahead, ≤ 30 days long (monthly: pickup in the window) ──
    try {
      assertBookingWindow(startDate, endDate, monthly ? { monthly: true } : undefined);
    } catch (windowErr) {
      if (windowErr instanceof BookingWindowError) {
        return res.status(StatusCode.BAD_REQUEST).json(windowErr.toJSON());
      }
      throw windowErr;
    }

    // ── Packages only: 12 hours or whole days (24 h each), ±1 minute ──
    // Customers can't book odd lengths (e.g. 6 PM → 8 AM = 14 h); Fleet / BM
    // adjust a booking afterwards (extension, reschedule). A 12-hour request
    // whose return falls outside office hours is still answered below with
    // BRANCH_SCHEDULE_RETURN_ADJUSTED (pickup + k × 24 h — a package too).
    // The 12-hour package held to closing (client item 6, e.g. 2 PM → 10:30 PM)
    // is a package as well: accepted when pickup + 12 h is outside the branch's
    // hours and the return is exactly its closing time on the pickup day. It is
    // priced as the full 12 hours and stored as pricingSnapshot.heldToClosing,
    // which every later re-price (extension, coupon, km, swap) bills by.
    let heldToClosing = false;
    if (!isCustomerPackageDuration(startDate, endDate)) {
      const packageBranchId =
        (vehicles.length > 0
          ? (await prisma.vehicle.findFirst({ where: { publicId: vehicles[0] }, select: { branchId: true } }))?.branchId
          : undefined) ?? (groupKeys?.length ? parseGroupKey(groupKeys[0]!)?.branchId : undefined);
      const packageSchedule = packageBranchId ? await loadBranchScheduleConfig(packageBranchId) : null;
      if (!packageSchedule || !isClampedHalfDay(packageSchedule, startDate, endDate)) {
        return res.status(StatusCode.BAD_REQUEST).json({
          success: false,
          code: BOOKING_PACKAGE_REQUIRED,
          message: BOOKING_PACKAGE_REQUIRED_MESSAGE,
        });
      }
      heldToClosing = true;
    }

    // ── No new booking while a rental is overdue (Nov 30 2026) — re-checked in
    // the transaction below. 409 CUSTOMER_HAS_OVERDUE_RENTAL.
    await assertNoOverdueRental(customerId);

    // ── One car + one scooter per driving licence (X3 / TODO 5) — re-checked
    // under a lock below. Classes from the cars picked and the groups' categories.
    const dlTypeClasses = await resolveTypeClasses({
      vehiclePublicIds: vehicles ?? [],
      categoryIds: (groupKeys ?? []).flatMap((gk) => {
        const parsedKey = parseGroupKey(gk);
        return parsedKey ? [parsedKey.categoryId] : [];
      }),
    });
    await assertDlFree({
      customerId,
      mode: "create",
      window: { startAt: startDate, endAt: endDate },
      typeClasses: dlTypeClasses,
    });

    // ── Resolve groupKeys to specific vehicles (atomic within the DB transaction below) ──
    // We pre-check here (outside tx) to return early on obvious mismatches.
    // The transaction below re-validates and assigns the actual vehicle atomically.
    const resolvedGroupVehicles: (typeof vehiclesData) = [];
    const resolvedGroupKeys: string[] = groupKeys ?? [];

    if (resolvedGroupKeys.length > 0) {
      for (const gk of resolvedGroupKeys) {
        if (!parseGroupKey(gk)) {
          return res.status(StatusCode.BAD_REQUEST).json({ message: `Invalid group key: ${gk}` });
        }
      }
    }

    // ── Fetch directly-referenced vehicles ────────────────────────────────────
    // Listable cars only (vehicleEligibility) — insurance included, like a group
    // key's units; the availability check below blocks their busy dates
    const vehiclesData = await prisma.vehicle.findMany({
      where: {
        publicId: { in: vehicles.length > 0 ? vehicles : ["__none__"] },
        ...listableVehicleWhere(),
      },
      include: {
        category: true,
        branch: { include: { pricingSetting: true } },
        pricingOverride: true,
        customPricing: true,
      },
    });

    if (vehiclesData.length !== vehicles.length) {
      const foundIds = vehiclesData.map((v) => v.publicId);
      const missingIds = vehicles.filter((id: string) => !foundIds.includes(id));
      return res.status(StatusCode.NOT_FOUND).json({
        message: "One or more vehicles not found",
        missingVehicles: missingIds,
      });
    }

    // Monthly: every car needs its own monthly price (never the branch default / daily rate)
    if (monthly) {
      const unpriced = vehiclesData.find((v) => !hasVehicleMonthlyPrice(v.customPricing));
      if (unpriced) {
        return res.status(StatusCode.UNPROCESSABLE_ENTITY).json({
          success: false,
          code: MONTHLY_PRICE_NOT_SET,
          message: MONTHLY_PRICE_NOT_SET_MESSAGE,
          vehicle: unpriced.publicId,
        });
      }
    }

    const items: any = [];
    // The branch's weekend days the items were priced with (stored in pricingSnapshot)
    let weekendDays: number[] | null = null;
    // The festival rules touching the window (stored in pricingSnapshot.specialRules)
    let specialRules: SpecialRule[] | null = null;

    // GST Rule Fetching — branchId is resolved from either directly-referenced vehicles
    // or from the parsed groupKey (for pure group-key bookings)
    let bookingBranchId: number | undefined = vehiclesData[0]?.branchId;
    if (!bookingBranchId && resolvedGroupKeys.length > 0) {
      const firstParsed = parseGroupKey(resolvedGroupKeys[0]!);
      bookingBranchId = firstParsed?.branchId;
    }
    if (!bookingBranchId) {
      return res.status(StatusCode.BAD_REQUEST).json({ message: "Could not resolve the branch for this booking" });
    }
    // No silent 9/9 fallback: a branch without a GST rule fails with
    // GST_RULE_MISSING (answered as 409 in the catch below).
    const { cgstRate, sgstRate, rate: totalTaxRate } = await getBranchGstRatesCached(bookingBranchId);

    let grandBaseTotal = 0;
    let grandDiscountTotal = 0;
    let grandTaxTotal = 0;
    let grandCGSTTotal = 0;
    let grandSGSTTotal = 0;
    let grandDeposit = 0;
    let grandFinalTotal = 0;
    let grandAdvanceAmount = 0; // sum of per-vehicle fixed advance amounts
    let grandDurationDiscountTotal = 0;
    let grandCouponDiscountTotal = 0;
    let durationDiscountLabel: string | null = null;
    // GST-inclusive totals (item 17) — what the customer sees; the grand* totals
    // above describe the same booking in taxable terms (stored on Booking)
    const inclGst = new InclGstTotals();

    // ── Payment plan + coupon context ──────────────────────────────────────────
    // Advance only (item 18): the amounts decide the plan, never the customer
    // or the branch setting — ADVANCE when 0 < advance < payable total, else
    // FULL. That needs the post-coupon totals, so the coupon is priced without
    // its payment-plan rules here, and they are checked below against the plan
    // actually charged (a vehicle with no advance is charged in full, so a
    // full-payment coupon is valid there).
    const customerPaymentMode = await getCustomerPaymentMode(bookingBranchId);
    // payment_flow is optional now (the zod default fills "FULL"): only a value
    // the client really sent is compared, so the response can flag a conversion.
    const requestedFlow: PaymentFlow | null =
      (req.body as { payment_flow?: unknown } | undefined)?.payment_flow != null ? payment_flow : null;
    // One coupon per booking: it is priced on the first vehicle only
    const requestedCoupon = couponCode ? normalizeCouponCode(couponCode) : undefined;
    let couponItemPriced = false;
    let appliedCouponRule: import("@repo/database/client").DiscountRule | undefined;
    const couponFor = () => {
      if (!requestedCoupon || couponItemPriced) return undefined;
      couponItemPriced = true;
      return requestedCoupon;
    };
    const couponItem = (): any => items.find((i: any) => i.appliedCouponCode);
    const rejectIfCouponInvalid = (pr: Awaited<ReturnType<typeof pricingEngine.calculateBookingPrice>>, couponSent: string | undefined) => {
      if (!couponSent) return;
      if (!pr.discountEvaluation.couponValid) {
        throw new CouponRejectedError(
          pr.discountEvaluation.couponFailureCode ?? "COUPON_INVALID",
          pr.discountEvaluation.couponFailureReason ?? "This coupon can't be used for this booking.",
        );
      }
      appliedCouponRule = pr.discountEvaluation.couponRule;
    };
    // Monthly: the 30 days must be billed as one month at the monthly price
    const assertMonthlyPriced = (pr: Awaited<ReturnType<typeof pricingEngine.calculateBookingPrice>>) => {
      if (monthly && pr.pricingBreakdown.billedAsType !== "MONTHLY") {
        throw Object.assign(new Error(MONTHLY_PRICE_NOT_SET_MESSAGE), { code: MONTHLY_PRICE_NOT_SET, status: 422 });
      }
    };

    // Calculate total duration info once for the booking overall constraints
    const bookingDuration = DurationCalculatorService.calculate(
      startDateDt,
      endDateDt,
    );

    // Batch availability check (DB + Redis holds) — single call for directly-referenced vehicles
    if (vehiclesData.length > 0) {
      const vehicleIdToPublicId = new Map(vehiclesData.map((v) => [v.id, v.publicId]));
      const unavailableIds = await getUnavailableVehicleIds(
        vehiclesData.map((v) => v.id),
        startDate,
        endDate,
        vehicleIdToPublicId,
      );
      for (const v of vehiclesData) {
        if (unavailableIds.has(v.id)) {
          return res.status(StatusCode.CONFLICT).json({
            message: `Vehicle ${v.make} ${v.model} is not available for the selected dates`,
          });
        }
      }
    }

    // ── Type-class limit pre-check ────────────────────────────────────────────
    // Build a representative entry for each groupKey slot using its categoryId
    // so we can detect conflicts before the transaction resolves the actual vehicle.
    const groupKeyRepVehicles: VehicleWithTypeClass[] = [];
    if (resolvedGroupKeys.length > 0) {
      const groupCategoryIds = resolvedGroupKeys.map((gk) => parseGroupKey(gk)!.categoryId);
      const groupCategories = await prisma.vehicleCategory.findMany({
        where: { id: { in: groupCategoryIds } },
        select: { id: true, typeClass: true },
      });
      const categoryTypeMap = new Map(groupCategories.map((c) => [c.id, c.typeClass]));
      for (const gk of resolvedGroupKeys) {
        const gkParsed = parseGroupKey(gk)!;
        groupKeyRepVehicles.push({
          id: 0,
          make: gkParsed.make,
          model: gkParsed.model,
          category: { typeClass: categoryTypeMap.get(gkParsed.categoryId) ?? "OTHER" },
        });
      }
    }

    // ── Branch schedule + restriction mode ───────────────────────────────────
    let branchRestrictionMode: "NONE" | "SAME_CATEGORY" | "ANY_VEHICLE" = "SAME_CATEGORY";

    if (bookingBranchId) {
      const branchData = await prisma.branch.findUnique({
        where: { id: bookingBranchId },
        select: {
          graceMinutes: true,
          is24Hours: true,
          bookingRestrictionMode: true,
          schedules: { select: { dayOfWeek: true, isOpen: true, openTime: true, closeTime: true } },
        },
      });

      if (branchData) {
        branchRestrictionMode = branchData.bookingRestrictionMode as "NONE" | "SAME_CATEGORY" | "ANY_VEHICLE";

        const scheduleConfig: BranchScheduleConfig = {
          schedules: branchData.schedules,
          graceMinutes: branchData.graceMinutes,
          is24Hours: branchData.is24Hours,
        };

        const pickupLocal = startDateDt.toJSDate();
        const returnLocal = endDateDt.toJSDate();

        // now: tonight's late window after the last pickup; no same-day pickup after closing
        const verdict = validateBookingSchedule(scheduleConfig, pickupLocal, returnLocal, { now: new Date() });

        if (verdict.status.startsWith("PICKUP_") || verdict.status === "NO_OPEN_DAY_IN_WINDOW") {
          return res.status(StatusCode.BAD_REQUEST).json({
            code: "BRANCH_SCHEDULE_VIOLATION",
            message: buildScheduleErrorMessage(verdict),
            verdict,
          });
        }

        if (verdict.status === "RETURN_BUMPED" && verdict.adjustedReturn) {
          // Never offer an adjusted return past the 30-day length limit
          try {
            assertBookingWindow(startDate, verdict.adjustedReturn);
          } catch (windowErr) {
            if (windowErr instanceof BookingWindowError) {
              return res.status(StatusCode.BAD_REQUEST).json({
                ...windowErr.toJSON(),
                message: `The branch is closed at the chosen return time, and the next open return (${verdict.nextOpenLabel ?? "next available time"}) is past the ${MAX_RENTAL_DAYS}-day limit. Please choose an earlier return.`,
              });
            }
            throw windowErr;
          }
          return res.status(StatusCode.BAD_REQUEST).json({
            code: "BRANCH_SCHEDULE_RETURN_ADJUSTED",
            message: `Return time adjusted to ${verdict.nextOpenLabel ?? "next available time"} due to branch operating hours. Please confirm the new return time.`,
            verdict,
          });
        }
      }
    }

    const { conflicts: typeClassConflicts } = await checkCustomerTypeClassLimits(
      customerId,
      [...vehiclesData, ...groupKeyRepVehicles],
      startDate,
      endDate,
      { restrictionMode: branchRestrictionMode, branchId: bookingBranchId ?? undefined },
    );
    if (typeClassConflicts.length > 0) {
      const c = typeClassConflicts[0]!;
      const message =
        c.reason === "ANY_VEHICLE"
          ? "You already have an active booking at this branch that overlaps the selected dates. Only one vehicle booking is allowed at a time."
          : `You already have an active ${c.typeClass === "TWO_WHEELER" ? "two-wheeler" : "four-wheeler"} booking that overlaps the selected dates. Only one ${c.typeClass === "TWO_WHEELER" ? "two-wheeler" : "four-wheeler"} booking is allowed at a time.`;
      return res.status(StatusCode.CONFLICT).json({
        code: "VEHICLE_TYPE_LIMIT_EXCEEDED",
        message,
        conflicts: typeClassConflicts,
      });
    }

    for (const v of vehiclesData) {

      // Calculate pricing via Phase 2 Pricing Engine
      const itemCoupon = couponFor();
      const pricingResult = await pricingEngine.calculateBookingPrice(
        v.id,
        startDateDt,
        endDateDt,
        v.branchId,
        customerId,
        itemCoupon,
        undefined,
        undefined,
        undefined,
        undefined,
        { deferPaymentPlanCheck: true, heldToClosing, monthlyPlan: monthly },
      );
      // A coupon that no longer applies is rejected, never silently dropped
      rejectIfCouponInvalid(pricingResult, itemCoupon);
      assertMonthlyPriced(pricingResult);

      const baseTotal = Number(pricingResult.basePrice.toString());
      const days = bookingDuration.days;
      const discountPercent =
        Number(pricingResult.discountPercent.toString()) / 100;
      const discountAmount = Number(pricingResult.discountAmount.toString());

      const deposit = Number(pricingResult.deposit.toString());

      const taxAmount = Number(pricingResult.taxAmount.toString());
      const cgstAmount = Number(pricingResult.cgstAmount.toString());
      const sgstAmount = Number(pricingResult.sgstAmount.toString());

      const finalTotal = Number(
        pricingResult.finalTotal.add(pricingResult.deposit).toString(),
      );

      items.push({
        publicId: v.publicId,
        make: v.make,
        model: v.model,
        category: v.category.name,
        branch: v.branch.name,
        vehicleId: v.id,
        days: bookingDuration.days,
        baseTotal,
        discountAmount,
        discountPercent: discountPercent * 100, // as percentage (e.g., 10 instead of 0.1)
        durationDiscountAmount: Number(pricingResult.durationDiscountAmount.toFixed(2)),
        durationDiscountLabel: pricingResult.durationDiscountLabel,
        durationSlabId: pricingResult.durationSlabId,
        couponDiscountAmount: Number(pricingResult.couponDiscountAmount.toFixed(2)),
        appliedCouponCode: pricingResult.appliedCouponCode ?? null,
        couponRuleId: pricingResult.couponRuleId ?? null,
        deposit,
        taxAmount,
        cgstAmount,
        sgstAmount,
        taxRate: Number(pricingResult.taxRate.toString()),
        finalTotal,
        // GST-inclusive rent view (item 17): rentInclGst is the price
        ...rentInclGstFields(pricingResult),
        // Include new details for frontend or snapshot
        pricingBreakdown: {
          periodType: pricingResult.pricingBreakdown.periodType,
          billableHours: bookingDuration.billableDuration,
          actualHours: bookingDuration.actualDuration,
          freeKmLimit: pricingResult.freeKmLimit,
          extraKmRate: Number(pricingResult.extraKmRate.toString()),
          billedAs: pricingResult.pricingBreakdown.billedAs,
          billedAsType: pricingResult.pricingBreakdown.billedAsType,
          // Weekend rates / festival rules charged (absent when none)
          ...(pricingResult.pricingBreakdown.weekend && { weekend: pricingResult.pricingBreakdown.weekend }),
          ...(pricingResult.pricingBreakdown.festival && { festival: pricingResult.pricingBreakdown.festival }),
        },
      });
      weekendDays ??= pricingResult.pricingBreakdown.weekendDays;
      specialRules = unionSpecialRules(specialRules, pricingResult.pricingBreakdown.specialRules);

      grandBaseTotal += baseTotal;
      grandDiscountTotal += discountAmount;
      grandDurationDiscountTotal += Number(pricingResult.durationDiscountAmount.toString());
      grandCouponDiscountTotal += Number(pricingResult.couponDiscountAmount.toString());
      inclGst.add(pricingResult);
      durationDiscountLabel ??= pricingResult.durationDiscountLabel;
      grandTaxTotal += taxAmount;
      grandCGSTTotal += cgstAmount;
      grandSGSTTotal += sgstAmount;
      grandDeposit += deposit;
      grandFinalTotal += finalTotal;
      grandAdvanceAmount += Number(v.advancePayAmount ?? 0);
    }

    // Pre-price group vehicles so grand totals are correct before payment initiation.
    // The representative is picked by the same rule as the public group page
    // (lowest-odometer unit free for the dates, Redis holds included), and the
    // transaction tries that unit first, so the price and advance shown are charged.
    const groupRepVehicleIds: number[] = [];
    let groupCouponIndex = -1; // which group slot carries the booking's coupon
    if (resolvedGroupKeys.length > 0) {
      const groupDurationInfo = DurationCalculatorService.calculate(startDateDt, endDateDt);
      for (const [gkIndex, gk] of resolvedGroupKeys.entries()) {
        const gkParsed = parseGroupKey(gk)!;
        console.log(`[booking] resolving group key: ${gk} → make:${gkParsed.make} model:${gkParsed.model} categoryId:${gkParsed.categoryId} branchId:${gkParsed.branchId}`);
        const targetMake = normalizeStr(gkParsed.make);
        const targetModel = normalizeStr(gkParsed.model);
        const candidates = await prisma.vehicle.findMany({
          where: {
            categoryId: gkParsed.categoryId,
            branchId: gkParsed.branchId,
            ...listableVehicleWhere(),
          },
          select: {
            id: true, publicId: true, status: true, make: true, model: true, branchId: true, categoryId: true, advancePayAmount: true,
            customPricing: { select: MONTHLY_PRICING_SELECT },
          },
          orderBy: [{ odo: "asc" }, { id: "asc" }],
        });
        let groupCandidates = candidates.filter(
          (v) =>
            normalizeStr(v.make) === targetMake &&
            normalizeStr(v.model) === targetModel &&
            !groupRepVehicleIds.includes(v.id) &&
            // Monthly: only units with their own monthly price
            (!monthly || hasVehicleMonthlyPrice(v.customPricing)),
        );

        if (gkParsed.dailyPricePaise != null && groupCandidates.length > 0) {
          const listingPriceMap = await getBatchListingPrices(
            groupCandidates,
            groupDurationInfo,
            { startAt: TimezoneService.toPrisma(startDateDt), endAt: TimezoneService.toPrisma(endDateDt) },
            monthly ? { monthlyPlan: true } : undefined,
          );
          groupCandidates = groupCandidates.filter(
            (v) => dailyPriceToPaise(Number(listingPriceMap.get(v.id)?.finalPrice ?? 0)) === gkParsed.dailyPricePaise,
          );
        }

        const { representative: repVehicle } = await pickGroupRepresentative(
          groupCandidates,
          startDate,
          endDate,
        );
        if (!repVehicle) {
          return res.status(StatusCode.CONFLICT).json({
            code: "NO_VEHICLE_AVAILABLE",
            message: `No ${gkParsed.make} ${gkParsed.model} is available for the selected dates. Please try different dates or refresh to see current availability.`,
          });
        }
        groupRepVehicleIds.push(repVehicle.id);
        console.log(`[booking] repVehicle id:${repVehicle.id} branchId:${repVehicle.branchId}`);
        const groupCoupon = couponFor();
        if (groupCoupon) groupCouponIndex = gkIndex;
        const pr = await pricingEngine.calculateBookingPrice(
          repVehicle.id, startDateDt, endDateDt, repVehicle.branchId, customerId, groupCoupon,
          undefined, undefined, undefined, undefined, { deferPaymentPlanCheck: true, heldToClosing, monthlyPlan: monthly },
        );
        rejectIfCouponInvalid(pr, groupCoupon);
        assertMonthlyPriced(pr);
        console.log(`[booking] pricing for vehicle ${repVehicle.id}: base:${pr.basePrice} discount:${pr.discountAmount} tax:${pr.taxAmount} deposit:${pr.deposit} finalTotal:${pr.finalTotal}`);
        grandBaseTotal     += Number(pr.basePrice.toString());
        grandDiscountTotal += Number(pr.discountAmount.toString());
        grandDurationDiscountTotal += Number(pr.durationDiscountAmount.toString());
        grandCouponDiscountTotal   += Number(pr.couponDiscountAmount.toString());
        inclGst.add(pr);
        durationDiscountLabel ??= pr.durationDiscountLabel;
        grandTaxTotal      += Number(pr.taxAmount.toString());
        grandCGSTTotal     += Number(pr.cgstAmount.toString());
        grandSGSTTotal     += Number(pr.sgstAmount.toString());
        grandDeposit       += Number(pr.deposit.toString());
        grandFinalTotal    += Number(pr.finalTotal.add(pr.deposit).toString());
        grandAdvanceAmount += Number(repVehicle.advancePayAmount ?? 0);
      }
    }

    grandBaseTotal = Number(grandBaseTotal.toFixed(2));
    grandDiscountTotal = Number(grandDiscountTotal.toFixed(2));
    grandTaxTotal = Number(grandTaxTotal.toFixed(2));
    grandCGSTTotal = Number(grandCGSTTotal.toFixed(2));
    grandSGSTTotal = Number(grandSGSTTotal.toFixed(2));
    grandDeposit = Number(grandDeposit.toFixed(2));
    grandFinalTotal = Number(grandFinalTotal.toFixed(2));
    grandAdvanceAmount = Number(grandAdvanceAmount.toFixed(2));
    grandDurationDiscountTotal = Number(grandDurationDiscountTotal.toFixed(2));
    grandCouponDiscountTotal = Number(grandCouponDiscountTotal.toFixed(2));
    const inclGstTotals = inclGst.view();

    // Effective plan (item 18): ADVANCE when 0 < advance < full payable (rental
    // after discounts + GST + deposit), else FULL with the reason. A plan an
    // old client sent is converted, never rejected.
    const paymentOptions = resolvePaymentOptions({
      mode: customerPaymentMode,
      advanceAmount: grandAdvanceAmount,
      payableTotal: grandFinalTotal,
    });
    const effectiveFlow = resolveEffectiveFlow(requestedFlow, paymentOptions);
    if (effectiveFlow.adjusted) {
      console.warn(
        `[booking] payment_flow ${requestedFlow ?? "(none)"} → ${effectiveFlow.flow} (${effectiveFlow.reason}) ` +
        `branch=${bookingBranchId} advance=${grandAdvanceAmount} total=${grandFinalTotal}`,
      );
    }
    const isAdvancePayment = effectiveFlow.flow === "ADVANCE";

    // The coupon's payment-plan rules (item 18): a full-payment-only coupon is
    // never usable on a customer booking, the rest are checked against the plan
    // actually charged (says why)
    if (appliedCouponRule) {
      const planCheck = checkCustomerCouponPlan(appliedCouponRule, paymentOptions);
      if (!planCheck.valid) {
        throw new CouponRejectedError(planCheck.code, planCheck.message);
      }
    }

    const chargeAmount = isAdvancePayment ? grandAdvanceAmount : grandFinalTotal;

    console.log(`[booking] pricing summary — base:${grandBaseTotal} discount:${grandDiscountTotal} tax:${grandTaxTotal} deposit:${grandDeposit} finalTotal:${grandFinalTotal} chargeAmount:${chargeAmount}`);

    if (chargeAmount <= 0) {
      return res.status(StatusCode.BAD_REQUEST).json({
        message: `Pricing error: calculated charge is ₹${chargeAmount}. Please ensure branch pricing or vehicle custom pricing is configured for this vehicle category.`,
      });
    }

    const remainingBalance = isAdvancePayment
      ? Number((grandFinalTotal - grandAdvanceAmount).toFixed(2))
      : 0;

    let transactionId: string;
    let razorpay: RazorpayCheckoutPayload | null = null;
    let encryptedFinalPrice: string | null = null;
    if (parsed.data.payment_type === "ONLINE") {
      // Razorpay Checkout opens in-app/in-page, so there is no redirect URL to
      // build — the client only needs the order id and the public key id.
      try {
        const order = await createRazorpayOrder(chargeAmount, {
          customerPublicId: customerpubId,
        });
        transactionId = order.orderId;
        razorpay = {
          orderId: order.orderId,
          keyId: order.keyId,
          amount: order.amount,
          amountInRupees: order.amountInRupees,
          currency: order.currency,
        };
      } catch (error: any) {
        console.error("Error initiating payment:", error);
        return res.status(StatusCode.BAD_REQUEST).json({
          success: false,
          message: `Payment failed (charge: ₹${chargeAmount}): ${error.message || "Failed to initiate payment gateway"}`,
        });
      }
    } else {
      transactionId = createID();
      encryptedFinalPrice = await jwt.sign(
        { finalPrice: chargeAmount },
        process.env.JWT_SECERT!,
        {
          expiresIn: "10m",
        },
      );
    }

    // Freeze branch charge config so return-flow employees see the correct modules
    const frozenChargeConfig = bookingBranchId
      ? await chargeConfigService.freezeChargeConfig(bookingBranchId)
      : null;

    const booking = await prisma.$transaction(async (tx) => {
      // A rental that went overdue since the check above still blocks (Nov 30 2026)
      await assertNoOverdueRental(customerId, tx);

      // Same driving licence on two concurrent holds: serialised here, one wins (X3)
      await lockAndAssertDlFree(
        { customerId, mode: "create", window: { startAt: startDate, endAt: endDate }, typeClasses: dlTypeClasses },
        tx,
      );

      // A car booked by itself: locked and re-checked here, so two checkouts
      // racing for it can't both hold it (the later one sees the first's HOLD)
      if (vehiclesData.length > 0) {
        const blocked = await lockAndFindBlockedVehicleIds(
          tx, vehiclesData.map((v) => v.id), startDate, endDate, { branchId: bookingBranchId },
        );
        const taken = vehiclesData.find((v) => blocked.has(v.id));
        if (taken) {
          throw Object.assign(
            new Error(`Vehicle ${taken.make} ${taken.model} is not available for the selected dates. Please try different dates or refresh to see current availability.`),
            { code: "NO_VEHICLE_AVAILABLE", status: 409 },
          );
        }
      }

      // Atomically resolve each groupKey to a specific vehicle within the transaction
      for (const [gkIndex, gk] of resolvedGroupKeys.entries()) {
        try {
          const resolved = await resolveVehicleFromGroup(
            gk,
            startDate,
            endDate,
            startDateDt,
            endDateDt,
            tx as any,
            groupRepVehicleIds[gkIndex],
            monthly,
          );
          resolvedGroupVehicles.push(resolved as any);
        } catch (err: any) {
          if (err.code === "NO_VEHICLE_AVAILABLE") {
            const parsed2 = parseGroupKey(gk);
            throw Object.assign(
              new Error(`No vehicles available for ${parsed2?.make ?? ""} ${parsed2?.model ?? ""} on the selected dates. Please try different dates or refresh to see current availability.`),
              { code: "NO_VEHICLE_AVAILABLE", status: 409 },
            );
          }
          throw err;
        }
      }

      // Re-price the resolved group vehicles and add them to items.
      // Grand totals were already computed from representative vehicles before payment
      // initiation — do NOT add to them again here to avoid double-counting.
      for (const [gvIndex, v] of resolvedGroupVehicles.entries()) {
        const groupCoupon = gvIndex === groupCouponIndex ? requestedCoupon : undefined;
        const pricingResult = await pricingEngine.calculateBookingPrice(
          v.id,
          startDateDt,
          endDateDt,
          v.branchId,
          customerId,
          groupCoupon,
          undefined,
          undefined,
          undefined,
          undefined,
          { paymentPlan: effectiveFlow.flow, heldToClosing, monthlyPlan: monthly },
        );
        rejectIfCouponInvalid(pricingResult, groupCoupon);
        assertMonthlyPriced(pricingResult);

        const baseTotal       = Number(pricingResult.basePrice.toString());
        const discountPercent = Number(pricingResult.discountPercent.toString()) / 100;
        const discountAmount  = Number(pricingResult.discountAmount.toString());
        const deposit         = Number(pricingResult.deposit.toString());
        const taxAmount       = Number(pricingResult.taxAmount.toString());
        const cgstAmount      = Number(pricingResult.cgstAmount.toString());
        const sgstAmount      = Number(pricingResult.sgstAmount.toString());
        const finalTotal      = Number(pricingResult.finalTotal.add(pricingResult.deposit).toString());

        items.push({
          publicId:          v.publicId,
          make:              v.make,
          model:             v.model,
          category:          v.category.name,
          branch:            v.branch.name,
          vehicleId:         v.id,
          days:              bookingDuration.days,
          baseTotal,
          discountAmount,
          discountPercent:   discountPercent * 100,
          durationDiscountAmount: Number(pricingResult.durationDiscountAmount.toFixed(2)),
          durationDiscountLabel:  pricingResult.durationDiscountLabel,
          durationSlabId:         pricingResult.durationSlabId,
          couponDiscountAmount:   Number(pricingResult.couponDiscountAmount.toFixed(2)),
          appliedCouponCode: pricingResult.appliedCouponCode ?? null,
          couponRuleId:      pricingResult.couponRuleId ?? null,
          deposit,
          taxAmount,
          cgstAmount,
          sgstAmount,
          taxRate:    Number(pricingResult.taxRate.toString()),
          finalTotal,
          // GST-inclusive rent view (item 17): rentInclGst is the price
          ...rentInclGstFields(pricingResult),
          pricingBreakdown: {
            periodType:    pricingResult.pricingBreakdown.periodType,
            billableHours: bookingDuration.billableDuration,
            actualHours:   bookingDuration.actualDuration,
            freeKmLimit:   pricingResult.freeKmLimit,
            extraKmRate:   Number(pricingResult.extraKmRate.toString()),
            billedAs:      pricingResult.pricingBreakdown.billedAs,
            billedAsType:  pricingResult.pricingBreakdown.billedAsType,
            ...(pricingResult.pricingBreakdown.weekend && { weekend: pricingResult.pricingBreakdown.weekend }),
            ...(pricingResult.pricingBreakdown.festival && { festival: pricingResult.pricingBreakdown.festival }),
          },
        });
        weekendDays ??= pricingResult.pricingBreakdown.weekendDays;
        specialRules = unionSpecialRules(specialRules, pricingResult.pricingBreakdown.specialRules);
      }

      // Race-condition guard: re-validate type-class limit inside the transaction
      const allResolvedVehicles = [...vehiclesData, ...resolvedGroupVehicles];
      const { conflicts: txTypeClassConflicts } = await checkCustomerTypeClassLimitsInTx(
        tx as any,
        customerId,
        allResolvedVehicles,
        startDate,
        endDate,
        { restrictionMode: branchRestrictionMode, branchId: bookingBranchId ?? undefined },
      );
      if (txTypeClassConflicts.length > 0) {
        const c = txTypeClassConflicts[0]!;
        const msg =
          c.reason === "ANY_VEHICLE"
            ? "You already have an active booking at this branch that overlaps the selected dates."
            : `You already have an active ${c.typeClass === "TWO_WHEELER" ? "two-wheeler" : "four-wheeler"} booking that overlaps the selected dates.`;
        throw Object.assign(new Error(msg), {
          code: "VEHICLE_TYPE_LIMIT_EXCEEDED",
          conflicts: txTypeClassConflicts,
        });
      }

      // Lock the coupon's rule before the booking names it, and keep the code read
      // under that lock: a code change takes the same lock and goes through only
      // while no booking uses the coupon, so it has either committed already (this
      // booking stores the new code) or waits and then sees this booking.
      const couponLine = couponItem();
      if (couponLine?.couponRuleId) {
        const lockedCode = await couponValidationService.lockRuleCode(tx, couponLine.couponRuleId);
        if (lockedCode) couponLine.appliedCouponCode = lockedCode;
      }

      const newBooking = await tx.booking.create({
        data: {
          publicId: createID(),
          customerId: customerId,
          kycFileId: kycFile?.id ?? null,
          branchId: (vehiclesData[0]?.branchId ?? resolvedGroupVehicles[0]?.branchId)!,
          startAt: startDate,
          endAt: endDate,
          days: bookingDuration.days,
          // 30-day packages price as MONTHLY but are standard bookings (not the monthly plan);
          // a customer monthly booking is stored like the counter monthly plan
          rentalPeriodType: monthly
            ? StoredRentalPeriodType.MONTHLY
            : standardRentalPeriodType(bookingDuration.periodType),
          actualHours: new Decimal(bookingDuration.actualDuration.toString()),
          billableHours: new Decimal(
            bookingDuration.billableDuration.toString(),
          ),
          holdExpiresAt: new Date(Date.now() + 10 * 60 * 1000),
          ...(couponItem()?.appliedCouponCode
            ? {
                couponCode: couponItem().appliedCouponCode,
                discountRuleId: couponItem().couponRuleId ?? undefined,
              }
            : {}),
          // 2-dp strings: Prisma stores a JS number in these unscaled Decimal
          // columns with float noise (8885.2 → 8885.200000000001)
          totalBase: grandBaseTotal.toFixed(2),
          totalDiscount: grandDiscountTotal.toFixed(2),
          totalDeposit: grandDeposit.toFixed(2),
          totalTax: grandTaxTotal.toFixed(2),
          totalFinal: grandFinalTotal.toFixed(2),
          isAdvancePayment: isAdvancePayment,
          advanceAmount: isAdvancePayment ? grandAdvanceAmount.toFixed(2) : 0,
          remainingBalance: remainingBalance.toFixed(2),
          transactionId,
          ...(frozenChargeConfig ? { frozenChargeConfig: frozenChargeConfig as any } : {}),
          pricingSnapshot: {
            items,
            // 12-hour package held to closing (client item 6): re-prices bill it as 12 hours
            ...(heldToClosing && { heldToClosing: true }),
            // The weekend days it was priced with: re-prices bill weekend blocks by them
            weekendDays: weekendDays ?? [],
            // The festival rules it was priced with (present = booked with festival
            // pricing in place): the BM coupon re-price bills festival blocks by them
            specialRules: specialRules ?? [],
            totals: {
              grandBaseTotal,
              grandDiscountTotal,
              grandDeposit,
              grandTaxTotal,
              grandCGSTTotal,
              grandSGSTTotal,
              taxRate: totalTaxRate,
              cgstRate,
              sgstRate,
              grandFinalTotal,
              // Discount layers (they add up to grandDiscountTotal)
              grandDurationDiscountTotal,
              grandCouponDiscountTotal,
              // GST-inclusive view (item 17): rent the customer sees, discounts off it
              ...inclGstTotals,
              durationDiscountLabel,
              couponCode: couponItem()?.appliedCouponCode ?? null,
              paymentFlowRequested: requestedFlow,
              paymentFlow: effectiveFlow.flow,
              customerPaymentMode,
            },
          },
          createdById: userData.id,
        },
      });
      await tx.bookingItem.createMany({
        data: items.map((i: any) => ({
          bookingId: newBooking.id,
          vehicleId: i.vehicleId,
          days: i.days,
          // String(n) is the exact decimal the number prints as (no float noise)
          baseTotal: String(i.baseTotal),
          discountAmount: String(i.discountAmount),
          discountPercent: String(i.discountPercent),
          deposit: String(i.deposit),
          taxAmount: String(i.taxAmount),
          cgstAmount: String(i.cgstAmount),
          sgstAmount: String(i.sgstAmount),
          taxRate: String(i.taxRate),
          finalTotal: String(i.finalTotal),
        })),
      });

      // Record coupon usage log so totalUsageLimit / perUserLimit checks are enforced.
      // Lock the rule and re-check the limits first: two holds racing for the last
      // use of a limited coupon serialise here and the second is rejected.
      const appliedCouponRuleId: number | null = couponItem()?.couponRuleId ?? null;
      if (appliedCouponRuleId && appliedCouponRule) {
        await couponValidationService.lockRule(tx, appliedCouponRuleId);
        const usage = await couponValidationService.checkUsageLimits(
          appliedCouponRule,
          { customerId, branchId: newBooking.branchId, bookingId: newBooking.id },
          tx,
        );
        if (!usage.valid) {
          throw new CouponRejectedError(
            usage.failureCode ?? "COUPON_USAGE_LIMIT_EXCEEDED",
            usage.failureReason ?? "This coupon has reached its usage limit.",
          );
        }
        await tx.couponUsageLog.create({
          data: {
            discountRuleId: appliedCouponRuleId,
            bookingId: newBooking.id,
            customerId,
            branchId: newBooking.branchId,
            // Only the coupon layer — the duration slab is not coupon savings.
            // What the coupon took off the GST-inclusive rent (item 17).
            discountedAmount: new Decimal(inclGstTotals.grandCouponDiscountInclGst),
          },
        });
      }

      // Discount layers on record (duration slab / coupon) for summaries and reports —
      // on the GST-inclusive rent the discounts were taken off (item 17)
      if (grandDiscountTotal > 0 || appliedCouponRuleId) {
        const firstSlabId = items.find((i: any) => i.durationSlabId)?.durationSlabId ?? null;
        const rentIncl = inclGstTotals.grandRentInclGst;
        const durationIncl = inclGstTotals.grandDurationDiscountInclGst;
        const couponIncl = inclGstTotals.grandCouponDiscountInclGst;
        await tx.discountApplication.create({
          data: {
            publicId: createID(),
            bookingId: newBooking.id,
            originalAmount: new Decimal(rentIncl).toFixed(2),
            durationDiscountAmount: new Decimal(durationIncl).toFixed(2),
            durationDiscountPercent: rentIncl > 0
              ? new Decimal(durationIncl).div(rentIncl).mul(100).toDecimalPlaces(4).toString()
              : "0",
            durationSlabId: firstSlabId,
            couponDiscountAmount: new Decimal(couponIncl).toFixed(2),
            couponDiscountPercent: rentIncl - durationIncl > 0
              ? new Decimal(couponIncl).div(new Decimal(rentIncl).sub(durationIncl)).mul(100).toDecimalPlaces(4).toString()
              : "0",
            discountRuleId: appliedCouponRuleId,
            manualDiscountAmount: "0.00",
            totalDiscountAmount: new Decimal(inclGstTotals.grandDiscountInclGst).toFixed(2),
            finalAmount: new Decimal(inclGstTotals.grandRentAfterDiscountInclGst).toFixed(2),
            paymentPlan: effectiveFlow.flow,
          },
        });
      }

      return newBooking;
    }, { timeout: 20000 });

    const holdId = booking.publicId;
    const holdExpiry = 10 * 60;

    const holdData = {
      vehicles: items,
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      totals: {
        grandBaseTotal,
        grandDiscountTotal,
        grandDeposit,
        grandTaxTotal,
        grandCGSTTotal,
        grandSGSTTotal,
        taxRate: totalTaxRate,
        grandFinalTotal,
      },
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + holdExpiry * 1000).toISOString(),
    };

    await redis.setex(holdId, holdExpiry, JSON.stringify(holdData));

    const allBookedVehicles = [...vehiclesData, ...resolvedGroupVehicles];
    const pipeline = redis.pipeline();
    for (const v of allBookedVehicles) {
      pipeline.sadd(`vehicle_holds:${v.publicId}`, holdId);
      pipeline.expire(`vehicle_holds:${v.publicId}`, holdExpiry);
    }
    await pipeline.exec();

    // Targeted availability cache invalidation
    try {
      await invalidateVehicleAvailability(redis, allBookedVehicles.map((v) => v.id));
    } catch (redisErr) {
      console.warn("[booking] Cache invalidation failed (non-fatal):", redisErr);
    }

    // Invalidate group listing caches for all affected groups
    try {
      await invalidateGroupListingCache(redis as any);
    } catch (redisErr) {
      console.warn("[booking] Group cache invalidation failed (non-fatal):", redisErr);
    }

    return res.status(StatusCode.OK).json({
      message: "Summary created successfully",
      holdId,
      // STANDARD (daily flow) or MONTHLY (customer monthly booking, 30 days)
      plan: monthly ? "MONTHLY" : "STANDARD",
      payment_type: parsed.data.payment_type,
      // The plan actually charged (may differ from the one requested — see paymentFlowAdjusted)
      payment_flow: effectiveFlow.flow,
      paymentFlowRequested: requestedFlow,
      paymentFlowAdjusted: effectiveFlow.adjusted,
      paymentFlowAdjustReason: effectiveFlow.reason,
      paymentFlowAdjustMessage: effectiveFlow.message,
      paymentOptions,
      isAdvancePayment,
      expiresIn: holdExpiry,
      expiresAt: holdData.expiresAt,
      data: {
        items,
        startDate: holdData.startDate,
        endDate: holdData.endDate,
        totals: {
          grandBaseTotal,
          grandDiscountTotal,
          grandDeposit,
          grandTaxTotal,
          grandCGSTTotal,
          grandSGSTTotal,
          taxRate: totalTaxRate,
          cgstRate,
          sgstRate,
          grandFinalTotal,
          grandDurationDiscountTotal,
          grandCouponDiscountTotal,
          // GST-inclusive view (item 17): rent the customer sees, discounts off it
          ...inclGstTotals,
          durationDiscountLabel,
          appliedCouponCode: couponItem()?.appliedCouponCode ?? null,
          advanceAmount: isAdvancePayment ? grandAdvanceAmount : grandFinalTotal,
          // Charged now (Razorpay order amount) and what stays due at pickup
          payNowAmount: chargeAmount,
          dueAtPickup: remainingBalance,
          remainingBalance,
          encryptedFinalPrice,
          transactionId,
          razorpay,
        },
      },
    });
  } catch (e: any) {
    if (e instanceof CouponRejectedError) {
      // Raised before the Razorpay order (or rolled back with the hold): the
      // customer is never charged an amount without the coupon they saw.
      return res.status(StatusCode.UNPROCESSABLE_ENTITY).json({
        success: false,
        code: e.code,
        message: e.message,
        couponRejected: true,
      });
    }
    if (e instanceof DlPhotosRequiredError) {
      return res.status(e.status).json(e.toJSON());
    }
    if (e instanceof OverdueRentalError) {
      return res.status(e.status).json(e.toJSON("customer"));
    }
    if (e instanceof DlInUseError) {
      // Customer-safe: never names the other booking
      return res.status(e.status).json(e.toJSON("customer"));
    }
    if (e?.code === "NO_VEHICLE_AVAILABLE") {
      return res.status(409).json({ code: "NO_VEHICLE_AVAILABLE", message: e.message });
    }
    if (e?.code === MONTHLY_PRICE_NOT_SET) {
      return res.status(StatusCode.UNPROCESSABLE_ENTITY).json({ success: false, code: MONTHLY_PRICE_NOT_SET, message: e.message });
    }
    if (isGstRuleMissing(e)) {
      return res.status(StatusCode.CONFLICT).json({ success: false, code: GST_RULE_MISSING, message: GST_RULE_MISSING_MESSAGE });
    }
    if (e?.code === "INVALID_GROUP_KEY") {
      return res.status(StatusCode.BAD_REQUEST).json({ message: e.message });
    }
    if (e?.code === "VEHICLE_TYPE_LIMIT_EXCEEDED") {
      return res.status(StatusCode.CONFLICT).json({
        code: "VEHICLE_TYPE_LIMIT_EXCEEDED",
        message: e.message,
        conflicts: e.conflicts ?? [],
      });
    }
    console.error("Error generating booking summary:", e);
    return res.status(StatusCode.INTERNAL_SERVER_ERROR).json({
      message: "Internal server error while generating booking summary",
    });
  }
};
