import { z } from "zod";
import { dlCollectionStatusSchema, dlDepositNoteSchema } from "./dl-status.js";
import { fastagBalanceSchema } from "./fastag.js";
import { FUEL_BARS_MESSAGE, FUEL_BARS_PATTERN } from "./fuel.js";

export const getVehicleDetailsSchema = z.object({
  id: z.string().min(16, "Vehicle ID length is invalid."),
});

export const bookingSummarySchema = z
  .object({
    vehicles: z.array(z.string().min(1)).optional().default([]),
    groupKeys: z.array(z.string().min(1)).optional().default([]),
    start: z.string().min(1),
    end: z.string().min(1),
    // KYC picture (X2): optional — the DL + Aadhaar NUMBERS gate the booking.
    // Blank / null is the same as omitted.
    file_public_id: z
      .string()
      .nullish()
      .transform((v) => v?.trim() || undefined),
    payment_type: z.enum(["CASH", "ONLINE"]),
    payment_flow: z.enum(["FULL", "ADVANCE"]).default("FULL"),
    couponCode: z.string().min(1).max(50).optional(),
    // Customer monthly booking (Oct 23 2026): MONTHLY = exactly 30 days at the
    // vehicle's own monthly price. Absent (old builds) = STANDARD (daily flow).
    plan: z
      .preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.enum(["STANDARD", "MONTHLY"]))
      .nullish()
      .transform((v) => v ?? undefined),
  })
  .refine(
    (data) => (data.vehicles.length + (data.groupKeys?.length ?? 0)) > 0,
    { message: "At least one vehicle or group key is required", path: ["vehicles"] },
  );

/**
 * Trip-type tags: "Within 20 km" (LOCAL) and "Beyond 20 km" (OUT_OF_UDUPI) of the
 * branch — client, Dec 2026; shown as "Udupi/Manipal" / "Out of Udupi" before, and
 * the stored values keep those names. The old tags
 * (Highway / Hill Station / Long Drive) are legacy: older app builds still send
 * them, and every one of them means a longer trip.
 */
export const VEHICLE_USE_CASES = ["LOCAL", "OUT_OF_UDUPI"] as const;
export type VehicleUseCaseValue = (typeof VEHICLE_USE_CASES)[number];
export const vehicleUseCaseSchema = z.enum(VEHICLE_USE_CASES);

export const VEHICLE_USE_CASE_LABELS: Record<VehicleUseCaseValue, string> = {
  LOCAL: "Within 20 km",
  OUT_OF_UDUPI: "Beyond 20 km",
};

/** Shown wherever a customer picks the trip type (mirrored in mobile/lib/tripTypes.ts). */
export const TRIP_RECOVERY_DISCLAIMER =
  "Distance is measured from our branch. No vehicle recovery service is available beyond a 20 km radius of the branch.";

/** Tags no longer offered; read (filters, saves, stored rows) as OUT_OF_UDUPI. */
export const LEGACY_VEHICLE_USE_CASES = ["HIGHWAY", "HILL_STATION", "LONG_DRIVE"] as const;

function mapLegacyUseCase(x: unknown): unknown {
  return (LEGACY_VEHICLE_USE_CASES as readonly unknown[]).includes(x) ? "OUT_OF_UDUPI" : x;
}

/**
 * The offered tags in a stored / received list: legacy tags become OUT_OF_UDUPI,
 * unknown values are dropped, duplicates removed, in VEHICLE_USE_CASES order.
 * Every API response serialises a vehicle's tags through this.
 */
export function normalizeUseCases(v: readonly unknown[] | null | undefined): VehicleUseCaseValue[] {
  const set = new Set((v ?? []).map((x) => mapLegacyUseCase(typeof x === "string" ? x.trim().toUpperCase() : x)));
  return VEHICLE_USE_CASES.filter((t) => set.has(t));
}

/**
 * Normalises a multipart/query tag value (undefined, '', 'A', 'A,B', ['A','B']) into a
 * de-duplicated array, legacy tags mapped to OUT_OF_UDUPI. Unknown values are kept so
 * the enum check can reject them.
 */
function toUseCaseArray(v: unknown): unknown {
  if (v === undefined || v === null) return v === null ? [] : undefined;
  const parts = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [v];
  const out = parts
    .map((x) => (typeof x === "string" ? x.trim().toUpperCase() : x))
    .filter((x) => x !== "")
    .map(mapLegacyUseCase);
  return Array.from(new Set(out));
}

/** Lenient parser for the public listing filter: unknown values are dropped, not rejected. */
export function parseUseCasesFilter(v: unknown): VehicleUseCaseValue[] {
  const arr = toUseCaseArray(v);
  if (!Array.isArray(arr)) return [];
  return normalizeUseCases(arr);
}

/**
 * The stored values a tag filter matches (Prisma `hasSome`): OUT_OF_UDUPI also
 * matches a row that still holds a legacy tag.
 */
export function useCaseStoredValues(
  tags: readonly VehicleUseCaseValue[],
): (VehicleUseCaseValue | (typeof LEGACY_VEHICLE_USE_CASES)[number])[] {
  return tags.includes("OUT_OF_UDUPI") ? [...tags, ...LEGACY_VEHICLE_USE_CASES] : [...tags];
}

export const useCasesFieldSchema = z.preprocess(
  toUseCaseArray,
  z.array(vehicleUseCaseSchema),
);

export const updateVehicleUseCasesSchema = z.object({
  useCases: useCasesFieldSchema.default([]),
});

/**
 * A per-unit charge rate (extra km / extra hour). Number("") is 0, so a cleared
 * form field used to save silently as ₹0 and make every later drop bill ₹0 — a
 * blank (or null) value is now a validation error. 0 itself is still allowed (a
 * deliberate "never charged"). Omitting the field keeps the default / stored value.
 */
const chargeRateField = (label: string) =>
  z
    .custom<unknown>((v) => !(v === null || (typeof v === "string" && v.trim() === "")), {
      message: `Enter the ${label} — 0 means it is never charged`,
    })
    .pipe(
      z.coerce
        .number({ invalid_type_error: `The ${label} must be a number` })
        .min(0, `The ${label} can't be negative`),
    )
    .optional();

/** Rate fields whose validation message is shown to the manager as-is. */
export const CHARGE_RATE_FIELDS = ["extraKmRate", "extraHourRate"] as const;

/** Optional document expiry date: "" (clear) or a parseable date string. */
const optionalDocDate = z
  .string()
  .trim()
  .refine((v) => v === "" || !Number.isNaN(Date.parse(v)), "Enter a valid date")
  .optional();

export const createVehicleSchema = z.object({
  make: z.string().min(1, "Make is required").transform((s) => s.trim().replace(/\s+/g, " ")),
  model: z.string().min(1, "Model is required").transform((s) => s.trim().replace(/\s+/g, " ")),
  year: z.coerce.number().int().min(1900).max(new Date().getFullYear() + 1).optional(),
  regNo: z.string().min(1, "Registration Number is required"),
  odo: z.coerce.number().min(0),
  insuranceExpiry: z.string(),
  // Other document expiries (Admin Reports 6.1, Oct 31 2026) — optional dates
  // (ISO / yyyy-MM-dd); "" clears a date on edit. Older clients don't send them.
  rcExpiry: optionalDocDate,
  permitExpiry: optionalDocDate,
  pucExpiry: optionalDocDate,
  fitnessExpiry: optionalDocDate,
  categoryId: z.coerce.number().int().positive(),
  policyNumber: z.string().min(1, "Policy Number is required"),
  provider: z.string().min(1, "Provider is required"),

  // Custom Pricing Fields. Every rent is GST-INCLUSIVE (what the customer pays).
  // totalRent12Hour / totalRent24Hour are the "Total rent incl. GST" the BM form
  // edits; when sent they win over price12Hour / price24Hour (older clients send
  // only those — the same totals). The server stores both plus rent without GST.
  hourlyRate: z.coerce.number().min(0).optional(),
  price12Hour: z.coerce.number().min(0).optional(),
  totalRent12Hour: z.coerce.number().min(0).optional(),
  freeKm12Hour: z.coerce.number().min(0).optional(),
  price24Hour: z.coerce.number().min(0).optional(),
  totalRent24Hour: z.coerce.number().min(0).optional(),
  freeKm24Hour: z.coerce.number().min(0).optional(),
  priceMonthly: z.coerce.number().min(0).optional(),
  freeKmMonthly: z.coerce.number().min(0).optional(),
  // Weekend rents (weekend-wise pricing), GST-inclusive and optional: blank / 0
  // = the weekday rent applies on the branch's weekend days too. Omitted = keep
  // what is stored.
  weekendTotalRent12Hour: z.coerce.number().min(0).optional(),
  weekendTotalRent24Hour: z.coerce.number().min(0).optional(),
  extraKmRate: chargeRateField("extra km rate"),
  extraHourRate: chargeRateField("extra hour rate"),
  isCustomPricingEnabled: z
    .boolean()
    .or(z.string().transform((v) => v === "true"))
    .optional(),
  advancePayAmount: z.coerce.number().min(0).optional(),
  fuelBar: z.coerce.number().min(0).optional(),
  fastagNumber: z.string().optional(),
  hasFastag: z
    .boolean()
    .or(z.string().transform((v) => v === "true"))
    .optional()
    .default(false),
  // Trip-type tags. Multipart: single value => string, repeated => array, '' => [].
  // Absent key => default [LOCAL] on create (every car can do trips within 20 km),
  // untouched on edit (partial()).
  useCases: useCasesFieldSchema.default(["LOCAL"]),
});

export const editVehicleSchema = createVehicleSchema.partial().extend({
  status: z.enum(["AVAILABLE", "OUT_FOR_RENTAL", "MAINTENANCE", "INACTIVE"]).optional(),
  deleteImageIds: z.union([z.string(), z.array(z.string())]).optional(),
  thumbnailImageId: z.string().optional(),
});

export const pickUpVehicleSchema = z.object({
  odo: z.coerce.number().min(0),
  fuelLevel: z.coerce.number().min(0),
  pickupImageIds: z.array(z.string().min(1)).optional(),
  captureImages: z
    .array(z.object({ fileId: z.string().min(1), label: z.string().min(1) }))
    .optional(),
  // Every photo's fileId (pickupImageIds + captureImages) in the order the photos
  // were taken (Oct 22 2026) — optional: older builds don't send it
  photoOrder: z.array(z.string()).max(200).optional(),
  requireManagerConfirmation: z.boolean().optional(),
  payRemainingAtPickup: z.boolean().optional(),
  // Licence custody (#3) is OPTIONAL (X1): dlStatus (+ dlDepositNote for DEPOSIT)
  // when staff record it; omitted or null ⇒ nothing recorded. Deprecated alias for
  // old builds: licenseCollected true ⇒ COLLECTED, false ⇒ NOT_COLLECTED.
  dlStatus: dlCollectionStatusSchema.nullish(),
  dlDepositNote: dlDepositNoteSchema.nullish(),
  licenseCollected: z.boolean().optional(),
});

export const managerConfirmPickupSchema = z.object({
  safetyDeposit: z.coerce.number().min(0),
  safetyDepositMethod: z.enum(["ONLINE_RAZORPAY", "CASH", "UPI"]).optional(),
});

export const createDamageReportSchema = z.object({
  bookingId: z.string().min(1, "Booking ID is required"),
  odo: z.coerce.number().min(0, "Odometer reading must be non-negative"),
  fuelLevel: z.coerce
    .number()
    .min(0)
    .max(100, "Fuel level must be between 0 and 100"),
  severity: z.string().min(1, "Severity is required"),
  chargeType: z.enum(["PENALTY", "COMPENSATION"], {
    required_error: "Damage type is required",
  }),
  damageImageIds: z.array(z.string().min(1)),
  returnImageIds: z.array(z.string().min(1)),
  notes: z.record(z.any()).optional(),
});

export const closeDamageReportSchema = z.object({
  disposition: z.enum(["AVAILABLE", "MAINTENANCE", "DAMAGED"]),
  finalCost: z.coerce.number().min(0, "Final cost must be non-negative"),
  paymentMethod: z.enum(["CASH", "ONLINE_RAZORPAY", "SPLIT"]).optional(),
  chargeType: z.enum(["PENALTY", "COMPENSATION"]).optional(),
  cashAmount: z.coerce.number().min(0).optional(),
  onlineAmount: z.coerce.number().min(0).optional(),
  onlineTransactionRef: z.string().optional(),
}).superRefine((d, ctx) => {
  const needsOnlineRef =
    d.paymentMethod === "ONLINE_RAZORPAY" ||
    (d.paymentMethod === "SPLIT" && (d.onlineAmount ?? 0) > 0);
  if (needsOnlineRef && !d.onlineTransactionRef?.trim()) {
    ctx.addIssue({ code: "custom", message: "Transaction reference required for online portion", path: ["onlineTransactionRef"] });
  }
});

export const createDepositRuleSchema = z.object({
  categoryId: z.coerce.number().min(1, "Category is required"),
  amount: z.coerce.number().min(0, "Amount must be positive"),
});

export const updateDepositRuleSchema = z.object({
  amount: z.coerce.number().min(0, "Amount must be positive"),
});

export const pricingDiscountSlabSchema = z.object({
  categoryId: z.number().int().positive(),
  days: z.number().int().min(1),
  multiplier: z.number().min(0).max(1), // Assuming 0.1to 1.0 (e.g. 0.9 = 10% off) or 0-100? The prisma model says Decimal. Usually multipliers are like 0.9 for 10% off. Let's assume user inputs Multiplier factor.
  // User said "multiplier Decimal".
});

// Readings taken at a mid-rental swap. Optional in the body: the server requires
// all four when the booking is PICKED_UP (400 READINGS_REQUIRED) and ignores them
// on a swap before pickup. null / "" count as not sent.
const swapOdometerSchema = z.preprocess(
  (v) => (v === null || v === "" ? undefined : v),
  z.coerce
    .number({ invalid_type_error: "Odometer must be a number" })
    .int("Odometer must be a whole number")
    .min(0, "Odometer can't be negative")
    .optional(),
);
const swapFuelBarsSchema = z.preprocess(
  (v) => (v === null || v === "" ? undefined : typeof v === "number" ? String(v) : v),
  z
    .string()
    .regex(FUEL_BARS_PATTERN, FUEL_BARS_MESSAGE)
    .optional(),
);
/**
 * Most photos of the replacement one mid-rental swap takes (after repeats of the
 * same file are dropped). Sized above a full pickup set: the pickup itself has
 * no cap and its draft keeps up to 60.
 */
export const SWAP_REPLACEMENT_PHOTOS_MAX = 100;

export function swapPhotosTooManyMessage(count: number): string {
  return `Too many photos of the replacement vehicle: ${count} sent, at most ${SWAP_REPLACEMENT_PHOTOS_MAX}. Remove some extra photos and try again.`;
}

/** Drops later entries repeating an earlier entry's fileId (a non-array passes through untouched). */
function dedupeSwapPhotosByFileId(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  const seen = new Set<string>();
  return value.filter((item) => {
    const raw = item && typeof item === "object" ? (item as { fileId?: unknown }).fileId : undefined;
    if (typeof raw !== "string" || raw.trim() === "") return true; // the field rule reports it
    const id = raw.trim();
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export const vehicleSwapSchema = z
  .object({
    newVehicleId: z.coerce
      .number()
      .int()
      .positive("New vehicle ID is required"),
    reason: z.enum(
      [
        "CUSTOMER_REQUEST",
        "MAINTENANCE",
        "UPGRADE",
        "DOWNGRADE",
        "DAMAGE",
        "OTHER",
      ],
      {
        errorMap: () => ({ message: "Valid swap reason is required" }),
      },
    ),
    reasonNotes: z.string().max(500).optional(),
    markOriginalForMaintenance: z.boolean().optional().default(false),
    originalVehicleNotes: z.string().max(1000).optional(),
    originalVehicleEndOdometer: swapOdometerSchema,
    originalVehicleFuelLevel: swapFuelBarsSchema,
    newVehicleStartOdometer: swapOdometerSchema,
    newVehicleFuelLevel: swapFuelBarsSchema,
    // Bill the pro-rated price difference at drop. Omitted (old app builds) =
    // not billed; the difference is still stored on the swap for audit.
    chargeDifference: z.boolean().optional(),
    // Photos of the replacement taken at a mid-rental swap (pickup photo
    // uploads: FileObject publicId + capture-config label). Sent (even empty)
    // by current clients: the server then requires the photos and FASTag
    // balances (400 SWAP_PHOTOS_REQUIRED / FASTAG_BALANCE_REQUIRED). Omitted
    // (app 1.0.0/1.0.1) = the swap goes ahead, flagged as without photos.
    // Nov 14 2026: the cap was 30, below what staff take of a car at pickup
    // (no cap there): a full set of the replacement was refused with "Too many
    // photos". The same file sent twice counts once (dropped here), and the cap
    // is SWAP_REPLACEMENT_PHOTOS_MAX with a message that says the numbers.
    replacementPhotos: z.preprocess(
      dedupeSwapPhotosByFileId,
      z
        .array(
          z.object({
            fileId: z.string().trim().min(1, "Photo file id is required"),
            label: z.preprocess(
              (v) => (v === null || (typeof v === "string" && v.trim() === "") ? undefined : v),
              z.string().trim().max(100).optional(),
            ),
          }),
        )
        .superRefine((photos, ctx) => {
          if (photos.length > SWAP_REPLACEMENT_PHOTOS_MAX) {
            ctx.addIssue({
              code: z.ZodIssueCode.too_big,
              type: "array",
              maximum: SWAP_REPLACEMENT_PHOTOS_MAX,
              inclusive: true,
              message: swapPhotosTooManyMessage(photos.length),
            });
          }
        })
        .optional(),
    ),
    // FASTag balances at a mid-rental swap: the returning car's closing
    // balance and the replacement's opening balance (cars with a FASTag)
    // (same 0 … 1,00,000 rule as the pickup / drop balances)
    oldVehicleFastagBalance: fastagBalanceSchema,
    newVehicleFastagBalance: fastagBalanceSchema,
  })
  .refine(
    (data) => {
      // If marking for maintenance, notes should be provided
      if (data.markOriginalForMaintenance && !data.originalVehicleNotes) {
        return false;
      }
      return true;
    },
    {
      message:
        "Original vehicle notes are required when marking for maintenance",
      path: ["originalVehicleNotes"],
    },
  );

export const swapHistoryQuerySchema = z
  .object({
    bookingId: z.coerce.number().int().positive().optional(),
    startDate: z.string().datetime().optional(),
    endDate: z.string().datetime().optional(),
    vehicleId: z.coerce.number().int().positive().optional(),
    reason: z
      .enum([
        "CUSTOMER_REQUEST",
        "MAINTENANCE",
        "UPGRADE",
        "DOWNGRADE",
        "DAMAGE",
        "OTHER",
      ])
      .optional(),
  })
  .refine(
    (data) => {
      // If bookingId is not provided, startDate and endDate are required
      if (!data.bookingId && (!data.startDate || !data.endDate)) {
        return false;
      }
      return true;
    },
    {
      message:
        "Start date and end date are required when bookingId is not provided",
    },
  );
