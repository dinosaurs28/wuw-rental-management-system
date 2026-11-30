/**
 * Waived & discounted charges report (client, Nov 30 2026) — the pure rules
 * (no database): which late-fee waiver is in effect after recomputes and edits,
 * and the totals by type, staff member and customer.
 *
 * Loaders: ./waivers.ts. Unit tests: ./waivers.test.ts.
 */

export const WAIVER_TYPES = [
  "LATE_FEE_WAIVED",
  "DROP_DISCOUNT",
  "PICKUP_DISCOUNT",
  "MANUAL_DISCOUNT",
  "CHARGE_OVERRIDE",
  "GOODWILL_REFUND",
] as const;
export type WaiverType = (typeof WAIVER_TYPES)[number];

export const WAIVER_TYPE_LABELS: Record<WaiverType, string> = {
  LATE_FEE_WAIVED: "Late fee waived",
  DROP_DISCOUNT: "Drop discount",
  PICKUP_DISCOUNT: "Pickup discount",
  MANUAL_DISCOUNT: "Manual discount (booking)",
  CHARGE_OVERRIDE: "Charge waived (override)",
  GOODWILL_REFUND: "Goodwill refund",
};

export interface WaiverRow {
  /** Unique row key (source + record id) */
  key: string;
  /** When it took effect */
  at: Date;
  branchName: string;
  branchPublicId: string;
  bookingPublicId: string;
  customerPublicId: string;
  customerName: string;
  customerPhone: string;
  vehicleRegNo: string | null;
  type: WaiverType;
  typeLabel: string;
  /** Money the customer didn't pay (₹, GST included where GST was taken off). null = not tracked. */
  amount: number | null;
  /** GST part of amount where recorded, else null */
  gst: number | null;
  reason: string | null;
  givenBy: string;
  approvedBy: string | null;
  /** Where the row was read from (for the auditor) */
  source: string;
}

export const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
export const num = (v: unknown): number => {
  if (v == null || v === "") return 0;
  const n = Number(String(v));
  return Number.isFinite(n) ? n : 0;
};

// ── Late fee waiver: the one in effect ──────────────────────────────────────

/** The late fee waiver as the drop left it. */
export interface DropLateState {
  at: Date;
  waived: boolean;
  /** Waived amount (no GST on late fees since item 8); null = not recorded */
  amount: number | null;
  reason: string | null;
  by: string;
  source: string;
}

/** One completed-drop edit (AuditLog RETURN_EDITED), oldest first. */
export interface DropEditEvent {
  at: Date;
  by: string;
  /** The edit changed the waiver (after.waiveReason present) */
  changedWaiver: boolean;
  /** after.waiveReason: null = waiver removed */
  waiveReason: string | null;
  /** Late charge on the bill before → after this edit (from the edit's money lines), null if not in them */
  lateBefore: number | null;
  lateAfter: number | null;
}

export interface EffectiveLateWaiver {
  at: Date;
  amount: number | null;
  reason: string | null;
  by: string;
  source: string;
}

/**
 * The late fee waiver in effect after the drop and every later edit, or null.
 * - a recomputed drop bill only keeps its last state (the caller passes the
 *   completed bill's metadata), so it is never counted twice;
 * - an edit that removes the waiver cancels it (the late fee is billed again);
 * - an edit that adds a waiver the drop didn't give: amount = the late charge the
 *   edit took off (its money lines), else not tracked; dated and attributed to the edit;
 * - an edit that only changes the reason keeps the original giver, amount and date.
 */
export function resolveLateWaiver(drop: DropLateState | null, edits: DropEditEvent[]): EffectiveLateWaiver | null {
  let state: EffectiveLateWaiver | null =
    drop && drop.waived ? { at: drop.at, amount: drop.amount, reason: drop.reason, by: drop.by, source: drop.source } : null;
  const ordered = [...edits].sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const e of ordered) {
    if (!e.changedWaiver) continue;
    if (e.waiveReason == null) {
      state = null;
      continue;
    }
    if (state) {
      state = { ...state, reason: e.waiveReason };
      continue;
    }
    const removed = e.lateBefore != null ? r2(e.lateBefore - (e.lateAfter ?? 0)) : null;
    state = {
      at: e.at,
      amount: removed != null && removed > 0 ? removed : null,
      reason: e.waiveReason,
      by: e.by,
      source: "Drop edit",
    };
  }
  return state;
}

// ── Totals ───────────────────────────────────────────────────────────────────

export interface WaiverGroup {
  key: string;
  label: string;
  count: number;
  /** Sum of tracked amounts */
  amount: number;
  /** Rows whose amount isn't tracked */
  notTracked: number;
}

export interface CustomerGroup extends WaiverGroup {
  phone: string;
  bookings: number;
}

export interface WaiverSummary {
  total: number;
  count: number;
  bookings: number;
  customers: number;
  notTracked: number;
  byType: WaiverGroup[];
  byStaff: WaiverGroup[];
  byCustomer: CustomerGroup[];
}

function add<G extends WaiverGroup>(map: Map<string, G>, key: string, init: () => G, amount: number | null) {
  const g = map.get(key) ?? init();
  g.count += 1;
  if (amount == null) g.notTracked += 1;
  else g.amount += amount;
  map.set(key, g);
  return g;
}

const byAmountDesc = (a: WaiverGroup, b: WaiverGroup) => b.amount - a.amount || b.count - a.count || a.label.localeCompare(b.label);

/** Totals overall, by type (fixed order), by staff member and by customer (top `topCustomers`, biggest first). */
export function summarizeWaivers(rows: WaiverRow[], opts: { topCustomers?: number } = {}): WaiverSummary {
  const types = new Map<string, WaiverGroup>();
  const staff = new Map<string, WaiverGroup>();
  const customers = new Map<string, CustomerGroup & { bookingSet: Set<string> }>();
  let total = 0;
  let notTracked = 0;
  for (const r of rows) {
    if (r.amount == null) notTracked += 1;
    else total += r.amount;
    add(types, r.type, () => ({ key: r.type, label: r.typeLabel, count: 0, amount: 0, notTracked: 0 }), r.amount);
    add(staff, r.givenBy, () => ({ key: r.givenBy, label: r.givenBy, count: 0, amount: 0, notTracked: 0 }), r.amount);
    const c = add(
      customers,
      r.customerPublicId,
      () => ({ key: r.customerPublicId, label: r.customerName, phone: r.customerPhone, count: 0, amount: 0, notTracked: 0, bookings: 0, bookingSet: new Set<string>() }),
      r.amount,
    );
    c.bookingSet.add(r.bookingPublicId);
  }
  const round = <G extends WaiverGroup>(g: G): G => ({ ...g, amount: r2(g.amount) });
  return {
    total: r2(total),
    count: rows.length,
    bookings: new Set(rows.map((r) => r.bookingPublicId)).size,
    customers: customers.size,
    notTracked,
    byType: WAIVER_TYPES.filter((t) => types.has(t)).map((t) => round(types.get(t)!)),
    byStaff: [...staff.values()].map(round).sort(byAmountDesc),
    byCustomer: [...customers.values()]
      .map(({ bookingSet, ...c }) => round({ ...c, bookings: bookingSet.size }))
      .sort(byAmountDesc)
      .slice(0, opts.topCustomers ?? 10),
  };
}

/** Rows newest first (stable on key). */
export const sortWaiverRows = (rows: WaiverRow[]): WaiverRow[] =>
  [...rows].sort((a, b) => b.at.getTime() - a.at.getTime() || a.key.localeCompare(b.key));

/** Is `at` inside the IST range (both ends inclusive)? */
export const inRange = (at: Date | null | undefined, range: { start: Date; end: Date }): at is Date =>
  !!at && at.getTime() >= range.start.getTime() && at.getTime() <= range.end.getTime();
