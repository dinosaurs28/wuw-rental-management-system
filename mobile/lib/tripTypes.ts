// Trip-type tags: "Within 20 km" (LOCAL) and "Beyond 20 km" (OUT_OF_UDUPI) of
// the branch (client, Dec 2026; the stored values keep their old names). Mirrors
// packages/schemas/src/vehicle.schema.ts — the legacy tags read as OUT_OF_UDUPI.

export const VEHICLE_USE_CASES = ['LOCAL', 'OUT_OF_UDUPI'] as const;
export type VehicleUseCase = (typeof VEHICLE_USE_CASES)[number];

export const VEHICLE_USE_CASE_LABELS: Record<VehicleUseCase, string> = {
  LOCAL: 'Within 20 km',
  OUT_OF_UDUPI: 'Beyond 20 km',
};

/** Shown wherever a customer picks the trip type, and at checkout. */
export const TRIP_RECOVERY_DISCLAIMER =
  'Distance is measured from our branch. No vehicle recovery service is available beyond a 20 km radius of the branch.';

/** Tags no longer offered; read as OUT_OF_UDUPI. */
export const LEGACY_VEHICLE_USE_CASES = ['HIGHWAY', 'HILL_STATION', 'LONG_DRIVE'] as const;

/** The offered tags in a list: legacy → OUT_OF_UDUPI, unknown dropped, deduped, fixed order. */
export function normalizeUseCases(v: readonly unknown[] | null | undefined): VehicleUseCase[] {
  const set = new Set(
    (v ?? []).map((x) => {
      const t = typeof x === 'string' ? x.trim().toUpperCase() : x;
      return (LEGACY_VEHICLE_USE_CASES as readonly unknown[]).includes(t) ? 'OUT_OF_UDUPI' : t;
    }),
  );
  return VEHICLE_USE_CASES.filter((t) => set.has(t));
}
