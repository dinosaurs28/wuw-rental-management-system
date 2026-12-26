import { Request, Response } from "express";
import { OperationNoteError, parseOperationNote } from "../../utils/booking/operationNote.js";
import { saveOperationNote } from "../../services/booking/operation-notes.service.js";
import { StatusCode } from "../../types/statusCode.js";
import {
  prisma,
  BookingStatus,
  VehicleStatus,
  BookingPhotoType,
  ExtensionStatus,
} from "@repo/database/client";
import { createID } from "../../utils/nanoID.js";
import { captureOrderStart } from "../../utils/photo-order.js";
import { deleteUploadedPhoto } from "../../services/booking-photo-file.service.js";
import { staffActivityService, StaffActionType, StaffEntityType } from "../../services/staffActivity/staffActivity.service.js";
import { auditService, AuditCategory } from "../../services/audit/audit.service.js";
import { r2 } from "../../lib/r2.client.js";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import fs from "fs/promises";
import { redis } from "../../lib/redisconfig.js";
import { invalidateVehicleAvailability, invalidateGroupListingCache } from "../../utils/cache/vehicleCacheKeys.js";
import path from "path";
import { processImage } from "../../utils/image-processor.js";
import { IMMUTABLE_CACHE_CONTROL } from "../../utils/photo-variant.js";
import { discardDisplayVariant, putDisplayVariant } from "../../services/photo-variant.service.js";
import { publicFileUrl } from "../../utils/file-url.js";
import { vehicleStatusAfterDrop, lockBookingForDrop } from "../../services/damage/drop-damage.service.js";
import { discardOperationDraft } from "../../services/booking/operation-draft.service.js";
import { activeExtensionState } from "../../services/charges/rental-timeline.service.js";
import { closeExtensionUpiQrs } from "../../services/payment/upi-qr.service.js";
import { notifyEvents } from "../../services/notification/notification.events.js";
import { z } from "zod";
import Decimal from "decimal.js";
import { ChargeType } from "@repo/database/client";
import {
  resolveKmAllowance,
  calculateKmCharge,
  getOdometerSegments,
  serializeKmCharge,
  KmAllowanceUnavailableError,
  type KmCharge,
  type OdometerSegments,
} from "../../services/charges/km-allowance.service.js";
import {
  resolveLateReturnPolicy,
  calculateLateReturnCharge,
  lateReturnLabel,
  serializeLateReturn,
} from "../../services/charges/late-return.service.js";
import {
  upsertLegacyReturnCharge,
  removeLegacyReturnCharge,
  removeStaleLegacySwapCharges,
  legacyVehicleSwapKey,
  LEGACY_EXTRA_KM_KEY,
  LEGACY_EXTRA_TIME_KEY,
  LEGACY_FASTAG_KEY,
} from "../../services/charges/legacy-return-charges.service.js";
import { getFastagLegs } from "../../services/charges/fastag-usage.service.js";
import { calculateFastagUsage, fastagBalanceField, serializeFastagUsage } from "../../services/charges/fastag-usage.js";
import { dropReadingsSignature, DROP_READINGS_CHANGED } from "../../services/charges/drop-readings.js";
import { syncLegacyReturnInvoice } from "../../services/invoice-finalization.service.js";
import { SAFETY_DEPOSIT_HANDLING } from "@repo/schemas";
import { computeBookingOwed } from "../../services/payment/booking-owed.service.js";
import { adjustmentPendingBody, findPendingAdjustment } from "../../services/booking/operation-edit-money.service.js";
import { recordDepositHandling } from "../../services/payment/safety-deposit.service.js";

const BUCKET_NAME = process.env.R2_BUCKET_NAME!;
const R2_PUBLIC_URL = process.env.R2_PUBLIC_URL!;

/** '' / null from a form field means "not sent", never 0. */
const blankToUndefined = (v: unknown) => (v === "" || v === null ? undefined : v);

/**
 * Legacy (non-Unified-Payments) drop. Older app builds send only returnImageIds,
 * requireManagerConfirmation and licenseReturned — every new field is optional.
 */
const completeReturnSchema = z.object({
  returnImageIds: z.array(z.string()).optional(),
  requireManagerConfirmation: z
    .union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")])
    .optional(),
  // Deprecated: the driving-licence-returned tick was removed from the drop — accepted and ignored
  licenseReturned: z.unknown().optional(),
  // Odometer at drop — extra km is worked out on the server and left for the manager to collect
  endOdometer: z.preprocess(
    blankToUndefined,
    z.coerce.number().int("End odometer must be a whole number").min(0, "End odometer can't be negative").optional(),
  ),
  // Extra km typed by staff — used only after a mid-rental swap recorded without odometer readings
  manualExtraKm: z.preprocess(
    blankToUndefined,
    z.coerce
      .number()
      .int("Extra km must be a whole number")
      .min(0, "Extra km can't be negative")
      .max(100000, "Extra km looks too large — check the figure")
      .optional(),
  ),
  // Late return: "Apply grace" for branches on MANUAL grace (ignored otherwise)
  applyGrace: z.boolean().optional(),
  // Late return: waive the automatic late charge — the reason is audit-logged
  waiveLateCharge: z
    .object({
      reason: z.string().trim().min(3, "Give a reason for waiving the late charge (at least 3 characters)"),
    })
    .nullable()
    .optional(),
  // Safety deposit (#6): SET_OFF (default) or REFUND_IN_FULL — recorded on the
  // booking and honoured by the branch manager's settlement (no drop bill here)
  safetyDepositHandling: z
    .enum(SAFETY_DEPOSIT_HANDLING, { message: "safetyDepositHandling must be SET_OFF or REFUND_IN_FULL" })
    .nullable()
    .optional(),
  // FASTag balance now (car with a FASTag): with every earlier reading present the
  // usage is recorded for the manager to collect, like extra km
  returnFastagBalance: fastagBalanceField,
  // FASTag charge typed by staff — used only when the balances can't measure the
  // usage (a reading is missing), as on the drop bill
  fastagAmount: z.preprocess(blankToUndefined, z.coerce.number().min(0, "FASTag charge can't be negative").optional()),
  fastagNotes: z.string().optional(),
});

/** A return charge the branch manager collects later (legacy drop). */
interface LegacyChargeLine {
  type: "EXTRA_KM" | "EXTRA_TIME" | "VEHICLE_SWAP" | "FASTAG";
  label: string;
  /** VEHICLE_SWAP: the swap's publicId; null otherwise */
  referenceId: string | null;
  /** taxable value (before GST) */
  amount: Decimal;
  cgst: Decimal;
  sgst: Decimal;
  gst: Decimal;
}

/** Refusal raised inside the completion transaction (mapped to its HTTP response). */
class CompleteRejection extends Error {
  constructor(
    public readonly status: number,
    public readonly body: Record<string, unknown>,
  ) {
    super(String(body.message));
    this.name = "CompleteRejection";
  }
}

/** 409 body for a drop already recorded and sent for the manager's confirmation. */
const RETURN_AWAITING_MANAGER_BODY = {
  code: "RETURN_AWAITING_MANAGER",
  message: "This return is already recorded and is waiting for the branch manager to confirm it.",
};

/** 409 body while a committed extension is unpaid or its cash awaits the manager. */
function extensionPendingBody(extension: { publicId: string; extensionStatus: ExtensionStatus }) {
  return {
    code: "EXTENSION_PENDING",
    message:
      extension.extensionStatus === ExtensionStatus.PAYMENT_COLLECTED
        ? "The extension's payment (cash or UPI) is waiting for the branch manager to confirm it. Ask them to confirm it, then complete the return."
        : "Collect or cancel the pending extension before completing the return.",
    pendingExtensionPublicId: extension.publicId,
    pendingExtensionStatus: extension.extensionStatus,
  };
}

export const UploadReturnImage = async (req: Request, res: Response) => {
  try {
    const file = req.file;
    if (!file) {
      return res.status(StatusCode.BAD_REQUEST).json({
        message: "File is required",
      });
    }

    // Upload to R2
    const fileContent = await fs.readFile(file.path);
    const ext = path.extname(file.originalname);
    const date = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
    const key = `returns/${date}/${createID()}${ext}`;

    // Process image with Sharp
    const processed = await processImage(fileContent);

    await r2.send(
      new PutObjectCommand({
        Bucket: BUCKET_NAME,
        Key: key,
        Body: processed.buffer,
        ContentType: processed.mimeType,
        CacheControl: IMMUTABLE_CACHE_CONTROL,
      }),
    );

    // Clean up local file
    await fs.unlink(file.path);

    // Its ~1200 px copy for the drop screen strips, once the original is stored
    // (a failed copy leaves displayKey null: the photo then shows from the original)
    const displayKey = await putDisplayVariant(key, processed.buffer);

    const filePublicId = createID();
    const fileRecord = await prisma.fileObject.create({
      data: {
        publicId: filePublicId,
        key: key,
        url: `${R2_PUBLIC_URL}/${key}`,
        displayKey,
        mime: processed.mimeType,
        size: processed.size,
        // Only this branch can remove it or attach it to a swap
        uploadedBranchId: req.branch_Id ?? null,
      },
    }).catch(async (error) => {
      // No row will point at the copy
      await discardDisplayVariant(displayKey);
      throw error;
    });

    return res.status(StatusCode.CREATED).json({
      message: "Return Image Uploaded Successfully",
      fileId: fileRecord.publicId,
      url: publicFileUrl(fileRecord),
    });
  } catch (error) {
    console.error("Error uploading return image:", error);
    // Try to cleanup temp file if it exists and error happened before unlink
    if (req.file) {
      await fs.unlink(req.file.path).catch(() => {});
    }
    return res.status(StatusCode.INTERNAL_SERVER_ERROR).json({
      message: "Internal Server Error during upload",
    });
  }
};

export const CompleteReturn = async (req: Request, res: Response) => {
  const { bookingId } = req.params;
  const branchId = req.branch_Id;

  try {
    const validation = completeReturnSchema.safeParse(req.body ?? {});
    if (!validation.success) {
      const issue = validation.error.issues[0];
      return res.status(StatusCode.BAD_REQUEST).json({
        code: "VALIDATION_FAILED",
        message: issue?.message ?? "Validation failed",
        errors: validation.error.format(),
      });
    }
    const {
      returnImageIds,
      requireManagerConfirmation,
      endOdometer,
      manualExtraKm,
      applyGrace,
      waiveLateCharge,
      returnFastagBalance,
      fastagAmount,
      fastagNotes,
    } = validation.data;
    // Old builds omit it — the deposit is then set off against the charges (default)
    const depositHandling = validation.data.safetyDepositHandling ?? "SET_OFF";
    // Optional drop note (Oct 20 2026): absent = left as saved (older builds), blank = none
    const dropNote = parseOperationNote(req.body?.dropNote, "dropNote");
    // The vehicle is back now — the late charge is measured to this moment
    const returnedAt = new Date();

    const booking = await prisma.booking.findFirst({
      where: {
        publicId: bookingId,
        branchId: branchId,
      },
      select: {
        id: true,
        publicId: true,
        status: true,
        endAt: true,
        branchId: true,
        isAdvancePayment: true,
        remainingBalance: true,
        remainingPaidAt: true,
        requiresManagerConfirmation: true,
        activeExtensionId: true,
        // Deposit already handed back (old manager flag) — no choice to record (#6)
        safetyDepositRefunded: true,
        items: {
          select: { vehicleId: true },
        },
        branch: { select: { chargeConfig: { select: { usePaymentSessions: true } } } },
      },
    });

    if (!booking) {
      return res.status(StatusCode.NOT_FOUND).json({
        message: "Booking not found or access denied",
      });
    }

    if (booking.status !== BookingStatus.PICKED_UP) {
      return res.status(StatusCode.BAD_REQUEST).json({
        message: `Cannot complete return. Current status: ${booking.status}`,
      });
    }

    // Already recorded and sent for the manager's confirmation: completing it again
    // would re-measure the late charge to now and skip the manager
    if (booking.requiresManagerConfirmation) {
      return res.status(StatusCode.CONFLICT).json(RETURN_AWAITING_MANAGER_BODY);
    }

    // Branches on payment sessions settle every drop (extra km, damage, discount) on
    // the drop bill — a plain complete here would skip that billing.
    const chargedAtDropCount = await prisma.damageReport.count({
      where: { bookingId: booking.id, chargedAtDrop: true },
    });
    if ((booking.branch?.chargeConfig?.usePaymentSessions ?? false) || chargedAtDropCount > 0) {
      return res.status(StatusCode.CONFLICT).json({
        code: "USE_DROP_BILL",
        message: "This return is settled on the drop bill. Use the drop bill to complete this return.",
      });
    }

    // A committed-but-unpaid extension has already moved endAt — it must not earn
    // free km or hide the late return (same rule as the drop bill)
    const extensionState = await activeExtensionState(booking.activeExtensionId);
    if (extensionState.blocking) {
      return res.status(StatusCode.CONFLICT).json(extensionPendingBody(extensionState.blocking));
    }

    // Advance payment gate: remaining balance MUST be collected before return
    if (booking.isAdvancePayment && !booking.remainingPaidAt) {
      return res.status(StatusCode.PAYMENT_REQUIRED).json({
        message: `Remaining balance of ₹${booking.remainingBalance} must be collected before completing the return.`,
        remainingBalance: booking.remainingBalance,
      });
    }

    const actingUserPublicId = req.public_Id;
    const actingUser = await prisma.user.findUnique({
      where: { publicId: actingUserPublicId },
      select: { id: true, name: true, role: true, branchId: true },
    });

    if (!actingUser) {
      return res.status(StatusCode.UNAUTHORIZED).json({
        message: "Unauthorized: User not found",
      });
    }

    // ── Extra km — server-computed from the end odometer, as on the drop bill ──
    // Older app builds don't send the reading: the return still completes, nothing is recorded.
    let km: KmCharge | null = null;
    let segments: OdometerSegments | null = null;
    if (endOdometer === undefined) {
      console.warn(
        `[return] CompleteReturn for booking ${booking.publicId} without endOdometer (older app build?) — extra km not recorded`,
      );
    } else {
      segments = await getOdometerSegments(booking.id);
      const vehicleSwapped = !segments.complete;
      if (!vehicleSwapped && segments.currentStartOdometer != null && endOdometer < segments.currentStartOdometer) {
        return res.status(StatusCode.BAD_REQUEST).json({
          code: "END_ODOMETER_TOO_LOW",
          message: segments.swapCount > 0
            ? `End odometer can't be less than the replacement vehicle's reading at the swap (${segments.currentStartOdometer} km).`
            : `End odometer can't be less than the pickup reading (${segments.currentStartOdometer} km).`,
        });
      }
      try {
        const allowance = await resolveKmAllowance(booking.id);
        km = calculateKmCharge(segments.currentStartOdometer, endOdometer, allowance, vehicleSwapped, {
          priorKm: segments.priorKm,
          manualExtraKm: vehicleSwapped ? manualExtraKm ?? null : null,
        });
      } catch (allowanceErr) {
        if (allowanceErr instanceof KmAllowanceUnavailableError) {
          return res.status(StatusCode.CONFLICT).json({
            code: "KM_ALLOWANCE_UNAVAILABLE",
            message: allowanceErr.message,
          });
        }
        throw allowanceErr;
      }
    }

    // ── Late return beyond endAt without a formal extension ──
    const latePolicy = await resolveLateReturnPolicy(booking.id);
    const late = calculateLateReturnCharge(booking.endAt, returnedAt, latePolicy, {
      applyGrace: applyGrace === true,
      waive: waiveLateCharge != null,
    });
    if (late.status === "RATE_UNAVAILABLE") {
      // Older builds can't waive, so a missing rate must not lock the drop — it is reported instead
      console.warn(
        `[return] Late return on booking ${booking.publicId} not billed: the vehicle has no extra-hour rate configured`,
      );
    }
    const lateWaiver = late.status === "WAIVED" && waiveLateCharge ? { reason: waiveLateCharge.reason } : null;

    // Distance / late return / vehicle upgrade — at face value, no GST (item 8)
    const chargeLines: LegacyChargeLine[] = [];
    if (km && km.extraKmCharge.gt(0)) {
      chargeLines.push({
        type: "EXTRA_KM",
        label: km.kmSource === "STAFF_ENTERED"
          ? `Extra km (entered at drop, vehicle swapped): ${km.extraKm} km × ₹${km.extraKmRate.toFixed(2)}`
          : `Extra km: ${km.extraKm} km × ₹${km.extraKmRate.toFixed(2)}`,
        referenceId: null,
        amount: km.extraKmCharge,
        cgst: new Decimal(0),
        sgst: new Decimal(0),
        gst: new Decimal(0),
      });
    }
    if (late.status === "CHARGED" && late.amount.gt(0)) {
      chargeLines.push({
        type: "EXTRA_TIME",
        label: lateReturnLabel(late),
        referenceId: null,
        amount: late.amount,
        cgst: new Decimal(0),
        sgst: new Decimal(0),
        gst: new Decimal(0),
      });
    }
    // Vehicle-swap difference staff chose to bill at the swap (one line per swap, no
    // GST) — the drop bill's VEHICLE_SWAP line, left for the manager to collect
    const chargedSwaps = await prisma.vehicleSwap.findMany({
      where: { bookingId: booking.id, chargeDifference: true, priceDifference: { gt: 0 } },
      orderBy: { swappedAt: "asc" },
      select: {
        publicId: true,
        priceDifference: true,
        originalVehicle: { select: { regNo: true } },
        newVehicle: { select: { regNo: true } },
      },
    });
    for (const swap of chargedSwaps) {
      chargeLines.push({
        type: "VEHICLE_SWAP",
        label: `Vehicle upgrade: ${swap.originalVehicle.regNo} → ${swap.newVehicle.regNo}`,
        referenceId: swap.publicId,
        amount: new Decimal(swap.priceDifference.toString()),
        cgst: new Decimal(0),
        sgst: new Decimal(0),
        gst: new Decimal(0),
      });
    }
    // FASTag usage between the balances read at pickup / swaps and now (no GST), when
    // every car with a FASTag has its readings; otherwise the charge staff typed (if any)
    const fastagLegs = await getFastagLegs(booking.id, returnFastagBalance ?? null);
    const fastagUsage = calculateFastagUsage(fastagLegs);
    const currentHasFastag = fastagLegs[fastagLegs.length - 1]?.hasFastag ?? false;
    if (fastagUsage.status === "COMPUTED") {
      if (fastagUsage.amount.gt(0)) {
        chargeLines.push({
          type: "FASTAG",
          label: fastagUsage.label!,
          referenceId: null,
          amount: fastagUsage.amount,
          cgst: new Decimal(0),
          sgst: new Decimal(0),
          gst: new Decimal(0),
        });
      }
    } else if (fastagAmount && fastagAmount > 0) {
      chargeLines.push({
        type: "FASTAG",
        label: fastagNotes?.trim() ? `FASTag: ${fastagNotes.trim()}` : "FASTag charges",
        referenceId: null,
        amount: new Decimal(fastagAmount).toDecimalPlaces(2),
        cgst: new Decimal(0),
        sgst: new Decimal(0),
        gst: new Decimal(0),
      });
    }
    const fastagLine = chargeLines.find((l) => l.type === "FASTAG");
    // Drop / recovery charges carry no GST (item 8): every line stays at face value
    // (cgst / sgst / gst 0) and its ChargeEntry is written with GST columns 0, so a
    // branch without a GST rule can still record the return.
    const kmLine = chargeLines.find((l) => l.type === "EXTRA_KM");
    const lateLine = chargeLines.find((l) => l.type === "EXTRA_TIME");
    const lateData = serializeLateReturn(late, null, lateWaiver);
    const returnChargesTotal = chargeLines.reduce((s, l) => s.plus(l.amount).plus(l.gst), new Decimal(0));

    const vehicleIds = booking.items.map((item) => item.vehicleId);
    const returnedStatuses = new Set<VehicleStatus>();
    // The uncommitted extension quote released below — its UPI QR is closed once the drop commits
    let releasedQuoteId = null as number | null;

    await prisma.$transaction(async (tx) => {
      // With the booking row locked, re-check what the charges were worked out from —
      // a second tap / another device can't record the return twice
      await lockBookingForDrop(tx as any, booking.id);
      const locked = await tx.booking.findUniqueOrThrow({
        where: { id: booking.id },
        select: { status: true, endAt: true, requiresManagerConfirmation: true, activeExtensionId: true },
      });
      if (locked.status !== BookingStatus.PICKED_UP) {
        throw new CompleteRejection(StatusCode.BAD_REQUEST, {
          message: `Cannot complete return. Current status: ${locked.status}`,
        });
      }
      if (locked.requiresManagerConfirmation) {
        throw new CompleteRejection(StatusCode.CONFLICT, RETURN_AWAITING_MANAGER_BODY);
      }
      // A safety deposit changed by an edit isn't held until that difference is settled
      const pendingAdjustment = await findPendingAdjustment(booking.id, tx as any);
      if (pendingAdjustment) throw new CompleteRejection(StatusCode.CONFLICT, adjustmentPendingBody(pendingAdjustment));
      const lockedExtension = await activeExtensionState(locked.activeExtensionId, tx as any);
      if (lockedExtension.blocking) {
        throw new CompleteRejection(StatusCode.CONFLICT, extensionPendingBody(lockedExtension.blocking));
      }
      if (locked.endAt.getTime() !== booking.endAt.getTime()) {
        throw new CompleteRejection(StatusCode.CONFLICT, {
          message: "The rental period changed while the return was being completed. Try again.",
        });
      }
      // Extra km and FASTag were worked out from readings read before the lock (pickup
      // odometer / FASTag balance, swap readings) — re-read them under it
      const [lockedSegments, lockedFastagLegs] = await Promise.all([
        segments ? getOdometerSegments(booking.id, tx as any) : Promise.resolve(null),
        getFastagLegs(booking.id, returnFastagBalance ?? null, tx as any),
      ]);
      if (dropReadingsSignature(lockedSegments, lockedFastagLegs) !== dropReadingsSignature(segments, fastagLegs)) {
        throw new CompleteRejection(StatusCode.CONFLICT, DROP_READINGS_CHANGED);
      }
      // A customer quote that was never committed holds no slot and no money —
      // release it so it can't be paid for after the vehicle is back
      if (lockedExtension.uncommittedQuoteId != null) {
        await tx.bookingExtension.update({
          where: { id: lockedExtension.uncommittedQuoteId },
          data: {
            extensionStatus: ExtensionStatus.CANCELLED,
            rejectionReason: "Released at drop: the vehicle was returned before the quote was paid",
          },
        });
        await tx.booking.update({ where: { id: booking.id }, data: { activeExtensionId: null } });
        releasedQuoteId = lockedExtension.uncommittedQuoteId;
      }

      // Actual return time, readings and the return charges the manager collects in Settlements
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          returnedAt,
          // FASTag balance now — kept for a car with a FASTag
          ...(currentHasFastag && returnFastagBalance !== undefined && {
            returnFastagBalance: returnFastagBalance.toFixed(2),
          }),
          ...(km && {
            endOdometer: km.endOdometer,
            // Unknown after a mid-rental swap recorded without readings
            totalKmDriven: km.autoKmSkipped ? null : km.kmDriven,
            freeKmLimit: km.includedKm,
            extraKmCharged: km.extraKm,
          }),
        },
      });

      // The Fleet Executive's optional drop note (who wrote it and when)
      await saveOperationNote(tx as any, { bookingId: booking.id, kind: "DROP", note: dropNote, actorId: actingUser.id, mode: "OPERATION" });

      if (km) {
        if (kmLine) {
          await upsertLegacyReturnCharge(tx as any, {
            bookingId: booking.id,
            moduleKey: LEGACY_EXTRA_KM_KEY,
            chargeType: ChargeType.EXTRA_KM,
            label: kmLine.label,
            amount: kmLine.amount,
            quantity: km.extraKm,
            unitRate: km.extraKmRate,
            actorId: actingUser.id,
            gst: null, // no GST on drop charges (item 8)
            details: { kmSource: km.kmSource, kmDriven: km.kmDriven, includedKm: km.includedKm },
          });
        } else {
          await removeLegacyReturnCharge(tx as any, booking.id, LEGACY_EXTRA_KM_KEY);
        }
      }

      if (lateLine && late.rate) {
        await upsertLegacyReturnCharge(tx as any, {
          bookingId: booking.id,
          moduleKey: LEGACY_EXTRA_TIME_KEY,
          chargeType: ChargeType.EXTRA_TIME,
          label: lateLine.label,
          amount: lateLine.amount,
          quantity: late.hours,
          unitRate: late.rate,
          actorId: actingUser.id,
          gst: null, // no GST on drop charges (item 8)
          details: {
            dueAt: late.dueAt.toISOString(),
            returnedAt: late.returnedAt.toISOString(),
            lateMinutes: late.lateMinutes,
            graceApplied: late.graceApplied,
            // What it was priced with, for a later edit
            price12Hour: late.price12Hour?.toFixed(2) ?? null,
            price24Hour: late.price24Hour?.toFixed(2) ?? null,
            breakdown: late.breakdown,
          },
        });
      } else {
        await removeLegacyReturnCharge(tx as any, booking.id, LEGACY_EXTRA_TIME_KEY);
      }

      // Vehicle-swap differences — one VEHICLE_SWAP row per chargeable swap
      const swapKeys: string[] = [];
      for (const line of chargeLines) {
        if (line.type !== "VEHICLE_SWAP" || !line.referenceId) continue;
        const moduleKey = legacyVehicleSwapKey(line.referenceId);
        swapKeys.push(moduleKey);
        await upsertLegacyReturnCharge(tx as any, {
          bookingId: booking.id,
          moduleKey,
          chargeType: ChargeType.VEHICLE_SWAP,
          label: line.label,
          amount: line.amount,
          quantity: 1,
          unitRate: line.amount,
          actorId: actingUser.id,
          gst: null, // no GST on drop charges (item 8)
          details: { swapPublicId: line.referenceId },
        });
      }
      await removeStaleLegacySwapCharges(tx as any, booking.id, swapKeys);

      // FASTag: the usage read from the balances, else the charge staff typed —
      // replaced only when one of them is given
      if (fastagLine) {
        await upsertLegacyReturnCharge(tx as any, {
          bookingId: booking.id,
          moduleKey: LEGACY_FASTAG_KEY,
          chargeType: ChargeType.FASTAG,
          label: fastagLine.label,
          amount: fastagLine.amount,
          quantity: 1,
          unitRate: fastagLine.amount,
          actorId: actingUser.id,
          gst: null, // no GST on drop charges (item 8)
          details: fastagUsage.status === "COMPUTED"
            ? { fastag: serializeFastagUsage(fastagUsage) }
            : { fastagSource: "STAFF_ENTERED" },
        });
      } else if (fastagUsage.status === "COMPUTED") {
        await removeLegacyReturnCharge(tx as any, booking.id, LEGACY_FASTAG_KEY);
      }

      // Safety deposit (#6): the staff's choice, honoured by the BM's settlement.
      // Recorded only when a deposit is actually held — and not when a manager
      // already marked it refunded (the settlement would count it again).
      if (
        !booking.safetyDepositRefunded &&
        (await computeBookingOwed(booking.id, tx as any)).safetyDepositHeld.gt(0)
      ) {
        await recordDepositHandling(tx as any, booking.id, depositHandling, "LEGACY", actingUser.id);
      }

      // The drop is submitted (completed, or sent to a manager): drop the paused
      // form saved for it (client item 2).
      await discardOperationDraft(booking.id, "RETURN", tx);

      if (requireManagerConfirmation) {
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            requiresManagerConfirmation: true,
          },
        });
        // The drop is recorded, so the car is open to other customers now
        // (isDropRecorded) — except one whose drop damage holds it for the
        // manager's review: that status is set now, not at the confirmation.
        for (const vehicleId of vehicleIds) {
          const status = await vehicleStatusAfterDrop(booking.id, vehicleId, tx as any);
          if (status && status !== VehicleStatus.AVAILABLE) {
            returnedStatuses.add(status);
            await tx.vehicle.update({ where: { id: vehicleId }, data: { status } });
          }
        }
      } else {
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            status: BookingStatus.RETURNED,
          },
        });

        // Damage recorded at drop holds that vehicle for the manager's disposition
        // (MANAGER_REPORTED); every other vehicle is back in the fleet.
        for (const vehicleId of vehicleIds) {
          const status = (await vehicleStatusAfterDrop(booking.id, vehicleId, tx as any)) ?? VehicleStatus.AVAILABLE;
          returnedStatuses.add(status);
          await tx.vehicle.update({
            where: { id: vehicleId },
            data: { status },
          });
        }
      }

      if (
        returnImageIds &&
        Array.isArray(returnImageIds) &&
        returnImageIds.length > 0
      ) {
        const files = await tx.fileObject.findMany({
          where: { publicId: { in: returnImageIds } },
        });

        if (files.length !== returnImageIds.length) {
          throw new CompleteRejection(StatusCode.BAD_REQUEST, { message: "One or more return photos are invalid — retake them." });
        }

        // In the order sent = the order the photos were taken (not the files' upload order)
        const fileIds = new Map(files.map((f) => [f.publicId, f.id]));
        const start = await captureOrderStart(tx, { bookingId: booking.id, type: BookingPhotoType.POST_RETURN });
        await tx.bookingPhoto.createMany({
          data: returnImageIds.map((publicId: string, i: number) => ({
            publicId: createID(),
            bookingId: booking.id,
            fileId: fileIds.get(publicId)!,
            type: BookingPhotoType.POST_RETURN,
            captureOrder: start + i,
          })),
        });
      }
    }, { timeout: 15000 });

    // The released quote's UPI QR would stay payable until it expires — close it
    // now (best-effort: never fails the drop; a payment that already landed on it
    // is refunded by the QR settlement, as for any cancelled extension)
    if (releasedQuoteId != null) {
      const quoteId = releasedQuoteId;
      closeExtensionUpiQrs(quoteId)
        .then(({ unresolved }) => {
          if (unresolved) {
            console.warn(`[return] Released extension ${quoteId} (booking ${booking.publicId}): a UPI QR could not be closed`);
          }
        })
        .catch((err) =>
          console.error(`[return] Closing UPI QRs of released extension ${quoteId} (booking ${booking.publicId}) failed:`, err),
        );
    }

    // The return charges just recorded belong on the tax invoice (and so in the
    // GST report) now; it stays PENDING until the manager's settlement clears them.
    syncLegacyReturnInvoice(booking.id).catch((err) =>
      console.error("[return] Invoice sync after legacy drop failed:", err),
    );

    // Logging outside the transaction — audit/activity logs add latency that can
    // push the transaction past Prisma's 5 s interactive timeout.
    await staffActivityService.logFromRequest(req, {
      actionType: requireManagerConfirmation ? StaffActionType.INITIATED : StaffActionType.COMPLETED,
      entityType: StaffEntityType.BOOKING,
      entityRef: booking.publicId,
      description: requireManagerConfirmation
        ? `Return approval requested for booking ${booking.publicId}`
        : `Vehicle return completed for booking ${booking.publicId}`,
    });

    if (!requireManagerConfirmation) {
      await auditService.log({
        actorId: actingUser.id,
        actorName: actingUser.name,
        actorRole: actingUser.role,
        actorBranchId: actingUser.branchId ?? undefined,
        action: "BOOKING_CHECKED_OUT",
        category: AuditCategory.BOOKING,
        description: `Vehicle returned by customer for booking ${booking.publicId}`,
        entity: "Booking",
        entityId: booking.publicId,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
        ...(dropNote !== undefined && { metadata: { dropNote } }),
      });
    }

    if (lateWaiver) {
      await auditService.log({
        actorId: actingUser.id,
        actorName: actingUser.name,
        actorRole: actingUser.role,
        actorBranchId: actingUser.branchId ?? undefined,
        action: "RETURN_LATE_CHARGE_WAIVED",
        category: AuditCategory.CHARGE,
        description: `Late return charge of ₹${lateData.waivedAmount} (${lateData.hours} hr, before GST) waived on booking ${booking.publicId}: ${lateWaiver.reason}`,
        entity: "Booking",
        entityId: booking.publicId,
        metadata: { late: lateData },
      });
      await staffActivityService.logFromRequest(req, {
        actionType: StaffActionType.OVERRIDDEN,
        entityType: StaffEntityType.BOOKING,
        entityRef: booking.publicId,
        description: `Late return charge ₹${lateData.waivedAmount} waived on booking ${booking.publicId}: ${lateWaiver.reason}`,
        metadata: { lateMinutes: lateData.lateMinutes, hours: lateData.hours, waiverReason: lateWaiver.reason },
      });
    }

    if (km?.kmSource === "STAFF_ENTERED") {
      await auditService.log({
        actorId: actingUser.id,
        actorName: actingUser.name,
        actorRole: actingUser.role,
        actorBranchId: actingUser.branchId ?? undefined,
        action: "RETURN_MANUAL_EXTRA_KM",
        category: AuditCategory.CHARGE,
        description: `Extra km entered by staff on booking ${booking.publicId} (vehicle swapped without odometer readings): ${km.manualExtraKm} km × ₹${km.extraKmRate.toFixed(2)} = ₹${km.extraKmCharge.toFixed(2)} before GST`,
        entity: "Booking",
        entityId: booking.publicId,
        metadata: { km: serializeKmCharge(km, segments) },
      });
    }

    if (chargeLines.length > 0) {
      await auditService.log({
        actorId: actingUser.id,
        actorName: actingUser.name,
        actorRole: actingUser.role,
        actorBranchId: actingUser.branchId ?? undefined,
        action: "RETURN_CHARGES_RECORDED",
        category: AuditCategory.CHARGE,
        description: `Return charges of ₹${returnChargesTotal.toFixed(2)} (incl. GST) recorded on booking ${booking.publicId} for the branch manager to collect`,
        entity: "Booking",
        entityId: booking.publicId,
        metadata: {
          lines: chargeLines.map((l) => ({ type: l.type, label: l.label, amount: l.amount.toFixed(2), gst: l.gst.toFixed(2) })),
          km: km ? serializeKmCharge(km, segments) : null,
          late: lateData,
          fastag: serializeFastagUsage(fastagUsage),
        },
      });
    }

    // Targeted availability cache invalidation (TASK-019) — also when the return
    // waits for the manager: a recorded drop releases the car (isDropRecorded)
    {
      try {
        await invalidateVehicleAvailability(redis, vehicleIds);
        await invalidateGroupListingCache(redis as any);
      } catch (redisErr) {
        console.warn("[return] Cache invalidation failed (non-fatal):", redisErr);
      }
    }

    if (requireManagerConfirmation) {
      void notifyEvents.returnApprovalRequested({ bookingId: booking.id, actorUserId: actingUser.id });
    } else {
      void notifyEvents.returnCompleted({ bookingId: booking.id, actorUserId: actingUser.id });
      void notifyEvents.damageReported({ bookingId: booking.id, actorUserId: actingUser.id });
    }

    const chargesNote = returnChargesTotal.gt(0)
      ? ` Return charges of ₹${returnChargesTotal.toFixed(2)} will be collected by the branch manager.`
      : "";
    // Safety deposit taken at pickup — settled by the branch manager per the choice above
    const depositTaken = (await computeBookingOwed(booking.id)).safetyDepositCharged;
    return res.status(StatusCode.OK).json({
      message: (requireManagerConfirmation
        ? "Return sent to manager for confirmation."
        : returnedStatuses.has(VehicleStatus.MANAGER_REPORTED)
          ? "Return Processed Successfully. Vehicle is held for the manager's damage review."
          : `Return Processed Successfully. Vehicle is now ${[...returnedStatuses].join(", ") || VehicleStatus.AVAILABLE}.`) + chargesNote,
      returnedAt: returnedAt.toISOString(),
      km: km ? serializeKmCharge(km, segments) : null,
      late: lateData,
      // FASTag usage from the balances (additive): COMPUTED / READINGS_MISSING / NO_FASTAG
      fastag: serializeFastagUsage(fastagUsage),
      returnCharges: {
        /** Collected by the branch manager in Settlements (legacy branches have no drop bill). */
        collectedBy: "BRANCH_MANAGER",
        // Drop / recovery charges carry no GST (item 8): no rates, every line non-taxable
        gstRates: null,
        lines: chargeLines.map((l) => ({
          type: l.type,
          label: l.label,
          // VEHICLE_SWAP: the swap's publicId
          referenceId: l.referenceId,
          taxable: false,
          amount: l.amount.toFixed(2),
          cgst: l.cgst.toFixed(2),
          sgst: l.sgst.toFixed(2),
          gst: l.gst.toFixed(2),
          total: l.amount.plus(l.gst).toFixed(2),
        })),
        total: returnChargesTotal.toFixed(2),
      },
      // Additive (#6): the deposit choice the branch manager's settlement honours
      safetyDeposit: depositTaken.gt(0) && !booking.safetyDepositRefunded
        ? { handling: depositHandling, amount: depositTaken.toFixed(2), settledBy: "BRANCH_MANAGER" }
        : null,
    });
  } catch (error) {
    if (error instanceof CompleteRejection) {
      return res.status(error.status).json(error.body);
    }
    if (error instanceof OperationNoteError) {
      return res.status(error.status).json(error.toJSON());
    }
    console.error("Return Action Error:", error);
    return res.status(StatusCode.INTERNAL_SERVER_ERROR).json({
      message: "Internal Server Error during Return",
    });
  }
};

export const DeleteReturnImage = async (req: Request, res: Response) => {
  const { publicId } = req.params;

  try {
    // Scoped to the branch the photo was uploaded from (Fleet / manager alike)
    const result = await deleteUploadedPhoto(publicId!, { branchId: req.branch_Id });

    if (result === "NOT_FOUND") {
      return res.status(StatusCode.NOT_FOUND).json({
        message: "File not found",
      });
    }

    // Already saved with the booking (return or damage recorded): keep it, so
    // the booking's photo still opens.
    if (result === "IN_USE") {
      return res.status(StatusCode.CONFLICT).json({
        success: false,
        code: "FILE_IN_USE",
        message: "This photo is already saved with the booking and can't be removed.",
      });
    }

    return res.status(StatusCode.OK).json({
      message: "File deleted successfully",
    });
  } catch (error) {
    console.error("Error deleting return image:", error);
    return res.status(StatusCode.INTERNAL_SERVER_ERROR).json({
      message: "Internal Server Error during deletion",
    });
  }
};
