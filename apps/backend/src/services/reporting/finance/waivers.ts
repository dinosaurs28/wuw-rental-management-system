/**
 * Waived & discounted charges report (client, Nov 30 2026): where money is
 * forgiven, by whom and why. Read-only. Rules (pure): ./waivers-rules.ts.
 *
 * Every row is dated when it took effect and filtered on that IST date; branch /
 * category / vehicle filters go through the BOOKING (its branch). Only waivers in
 * effect are listed. Source of truth per type:
 *
 *  Late fee waived   Unified Payments drop: the COMPLETED RETURN PaymentSession's
 *                    metadata.late (waived, waivedAmount, waiverReason) — rewritten on
 *                    every recompute, so a bill computed several times counts once.
 *                    Who: the latest AuditLog RETURN_LATE_CHARGE_WAIVED on that session
 *                    (the session doesn't store who waived; AuditLog is the only record).
 *                    Legacy drop (CompleteReturn, no drop bill): AuditLog
 *                    RETURN_LATE_CHARGE_WAIVED on the Booking is the ONLY record of the
 *                    waiver (metadata.late.waivedAmount / waiverReason).
 *                    Completed-drop edits: AuditLog RETURN_EDITED (after.waiveReason,
 *                    money lines) is the only record of who / when a waiver was added or
 *                    removed by an edit — see resolveLateWaiver.
 *  Drop discount     Non-voided DISCOUNT ledger lines (referenceType DROP_DISCOUNT) on a
 *                    COMPLETED RETURN session (recomputes void the old line) and edit
 *                    delta lines on non-abandoned ADJUSTMENT sessions (signed: a lowered
 *                    discount is negative). Amount = |line| (discount + the GST it took
 *                    off). Who: the latest RETURN_DISCOUNT_APPLIED audit on the session,
 *                    else the line's actor.
 *  Pickup discount   Booking.pricingSnapshot.pickupDiscount — written only once the
 *                    discount is folded into the booking (pickup bill paid / legacy /
 *                    Edit Pickup), and kept current by edits. amount (off the GST-inclusive
 *                    rent), gst, reason, appliedById, appliedAt.
 *  Manual discount   ManualDiscount rows APPROVED (approver when approval was required),
 *                    bookings not cancelled / expired. Amount as recorded on the row.
 *  Charge override   ChargeOverride APPROVED / AUTO_APPROVED (waivedAmount, actor, approver).
 *  Goodwill refund   PaymentTransaction refund rows (COLLECTED / CONFIRMED, not voided)
 *                    with goodwillAmount > 0 — money paid back beyond what was owed.
 *
 * Not included: coupons and duration slabs (planned promotions — Discounts & Refunds
 * report), extension discounts (pricing slabs, nobody gives them).
 */
import { prisma, Prisma, PaymentSessionStatus, PaymentSessionType } from "@repo/database/client";
import { bookingScopeFromFilters, type ReportFilters } from "../../../utils/reporting/index.js";
import { DROP_DISCOUNT_REF } from "../../damage/drop-damage.service.js";
import { readPickupDiscount } from "../../discount/pickup-discount-rules.js";
import { REFUND_PURPOSES } from "./collections.js";
import { refundKindOf, REFUND_KIND_LABELS } from "./discounts-refunds.js";
import {
  WAIVER_TYPE_LABELS,
  inRange,
  num,
  r2,
  resolveLateWaiver,
  sortWaiverRows,
  summarizeWaivers,
  type DropEditEvent,
  type DropLateState,
  type WaiverRow,
  type WaiverSummary,
  type WaiverType,
} from "./waivers-rules.js";

type Range = { start: Date; end: Date };
type Scope = Pick<ReportFilters, "branchPublicId" | "categoryPublicIds" | "vehiclePublicId">;

const BOOKING_SELECT = {
  id: true,
  publicId: true,
  status: true,
  pricingSnapshot: true,
  branch: { select: { name: true, publicId: true } },
  customer: { select: { publicId: true, user: { select: { name: true, phone: true } } } },
  items: { orderBy: { id: "asc" }, select: { vehicle: { select: { regNo: true } } } },
} satisfies Prisma.BookingSelect;
type BookingInfo = Prisma.BookingGetPayload<{ select: typeof BOOKING_SELECT }>;

/** Bookings whose discounts stand (not cancelled / expired holds). */
const LIVE_BOOKING: Prisma.BookingWhereInput = { status: { notIn: ["CANCELLED", "HOLD", "HOLD_EXPIRED"] } };

function row(
  b: BookingInfo,
  type: WaiverType,
  r: { key: string; at: Date; amount: number | null; gst?: number | null; reason: string | null; givenBy: string | null; approvedBy?: string | null; source: string },
): WaiverRow {
  const regs = [...new Set(b.items.map((i) => i.vehicle?.regNo).filter((x): x is string => !!x))];
  return {
    key: r.key,
    at: r.at,
    branchName: b.branch.name,
    branchPublicId: b.branch.publicId,
    bookingPublicId: b.publicId,
    customerPublicId: b.customer.publicId,
    customerName: b.customer.user.name,
    customerPhone: b.customer.user.phone,
    vehicleRegNo: regs.length ? regs.join(" / ") : null,
    type,
    typeLabel: WAIVER_TYPE_LABELS[type],
    amount: r.amount == null ? null : r2(r.amount),
    gst: r.gst == null ? null : r2(r.gst),
    reason: r.reason?.trim() || null,
    givenBy: r.givenBy?.trim() || "Not recorded",
    approvedBy: r.approvedBy ?? null,
    source: r.source,
  };
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const asObj = (v: unknown): Record<string, any> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : {});

// ── Late fee waived ─────────────────────────────────────────────────────────

async function loadLateWaivers(scope: Scope, range: Range): Promise<WaiverRow[]> {
  const when = { gte: range.start, lte: range.end };
  const [sessionsInRange, legacyInRange, editsInRange] = await Promise.all([
    prisma.paymentSession.findMany({
      where: {
        sessionType: PaymentSessionType.RETURN,
        status: PaymentSessionStatus.COMPLETED,
        completedAt: when,
        metadata: { path: ["late", "waived"], equals: true },
      },
      select: { bookingId: true },
    }),
    prisma.auditLog.findMany({
      where: { action: "RETURN_LATE_CHARGE_WAIVED", entity: "Booking", createdAt: when },
      select: { entityId: true },
    }),
    prisma.auditLog.findMany({
      where: { action: "RETURN_EDITED", entity: "Booking", createdAt: when },
      select: { entityId: true, after: true },
    }),
  ]);
  const ids = [...new Set(sessionsInRange.map((s) => s.bookingId))];
  const pubs = [
    ...new Set([
      ...legacyInRange.map((a) => a.entityId),
      ...editsInRange.filter((a) => "waiveReason" in asObj(a.after)).map((a) => a.entityId),
    ]),
  ];
  if (!ids.length && !pubs.length) return [];

  const bookings = await prisma.booking.findMany({
    where: { AND: [bookingScopeFromFilters(scope), { OR: [{ id: { in: ids } }, { publicId: { in: pubs } }] }] },
    select: BOOKING_SELECT,
  });
  if (!bookings.length) return [];
  const bIds = bookings.map((b) => b.id);
  const bPubs = bookings.map((b) => b.publicId);

  const [sessions, legacyAudits, editAudits] = await Promise.all([
    prisma.paymentSession.findMany({
      where: { bookingId: { in: bIds }, sessionType: PaymentSessionType.RETURN, status: PaymentSessionStatus.COMPLETED },
      orderBy: { completedAt: "desc" },
      select: { publicId: true, bookingId: true, completedAt: true, updatedAt: true, metadata: true, actor: { select: { name: true } } },
    }),
    // Legacy drop: the audit row is the only record of the waiver
    prisma.auditLog.findMany({
      where: { action: "RETURN_LATE_CHARGE_WAIVED", entity: "Booking", entityId: { in: bPubs } },
      orderBy: { createdAt: "desc" },
      select: { entityId: true, createdAt: true, actorName: true, metadata: true },
    }),
    // Completed-drop edits: the audit row is the only record of who changed the waiver, and when
    prisma.auditLog.findMany({
      where: { action: "RETURN_EDITED", entity: "Booking", entityId: { in: bPubs } },
      orderBy: { createdAt: "asc" },
      select: { entityId: true, createdAt: true, actorName: true, after: true, metadata: true },
    }),
  ]);
  const latestSession = new Map<number, (typeof sessions)[number]>();
  for (const s of sessions) if (!latestSession.has(s.bookingId)) latestSession.set(s.bookingId, s);
  const sessionPubs = [...latestSession.values()].map((s) => s.publicId);
  // Who waived on the drop bill: the session metadata doesn't store it — AuditLog only
  const waiverAudits = sessionPubs.length
    ? await prisma.auditLog.findMany({
        where: { action: "RETURN_LATE_CHARGE_WAIVED", entity: "PaymentSession", entityId: { in: sessionPubs } },
        orderBy: { createdAt: "desc" },
        select: { entityId: true, actorName: true },
      })
    : [];
  const waiverBy = new Map<string, string>();
  for (const a of waiverAudits) if (!waiverBy.has(a.entityId)) waiverBy.set(a.entityId, a.actorName);

  const out: WaiverRow[] = [];
  for (const b of bookings) {
    let drop: DropLateState | null = null;
    const s = latestSession.get(b.id);
    if (s) {
      const late = asObj(asObj(s.metadata).late);
      drop = {
        at: s.completedAt ?? s.updatedAt,
        waived: late.waived === true,
        amount: late.waivedAmount != null ? num(late.waivedAmount) : null,
        reason: str(late.waiverReason),
        by: waiverBy.get(s.publicId) ?? s.actor.name,
        source: "Drop bill",
      };
    } else {
      const a = legacyAudits.find((x) => x.entityId === b.publicId);
      if (a) {
        const late = asObj(asObj(a.metadata).late);
        drop = {
          at: a.createdAt,
          waived: true,
          amount: late.waivedAmount != null ? num(late.waivedAmount) : null,
          reason: str(late.waiverReason),
          by: a.actorName,
          source: "Audit log (legacy drop)",
        };
      }
    }
    const edits: DropEditEvent[] = editAudits
      .filter((a) => a.entityId === b.publicId)
      .map((a) => {
        const after = asObj(a.after);
        const lines = Array.isArray(asObj(asObj(a.metadata).money).lines) ? (asObj(asObj(a.metadata).money).lines as unknown[]) : [];
        const lateLine = lines.map(asObj).find((l) => l.entryType === "EXTRA_TIME");
        return {
          at: a.createdAt,
          by: a.actorName,
          changedWaiver: "waiveReason" in after,
          waiveReason: str(after.waiveReason),
          lateBefore: lateLine ? num(lateLine.oldAmount) : null,
          lateAfter: lateLine ? num(lateLine.newAmount) : null,
        };
      });
    const eff = resolveLateWaiver(drop, edits);
    if (!eff || !inRange(eff.at, range)) continue;
    out.push(
      row(b, "LATE_FEE_WAIVED", {
        key: `late:${b.publicId}`,
        at: eff.at,
        amount: eff.amount,
        gst: null,
        reason: eff.reason,
        givenBy: eff.by,
        source: eff.source,
      }),
    );
  }
  return out;
}

// ── Drop discount ───────────────────────────────────────────────────────────

async function loadDropDiscounts(scope: Scope, range: Range): Promise<WaiverRow[]> {
  const when = { gte: range.start, lte: range.end };
  const lines = await prisma.ledgerEntry.findMany({
    where: {
      isVoided: false,
      entryType: "DISCOUNT",
      referenceType: DROP_DISCOUNT_REF,
      booking: bookingScopeFromFilters(scope),
      OR: [
        { session: { sessionType: PaymentSessionType.RETURN, status: PaymentSessionStatus.COMPLETED, completedAt: when } },
        { session: { sessionType: PaymentSessionType.ADJUSTMENT, status: { not: PaymentSessionStatus.ABANDONED } }, createdAt: when },
      ],
    },
    select: {
      publicId: true,
      amount: true,
      gstAmount: true,
      description: true,
      metadata: true,
      createdAt: true,
      actor: { select: { name: true } },
      session: { select: { publicId: true, sessionType: true, completedAt: true } },
      booking: { select: BOOKING_SELECT },
    },
  });
  if (!lines.length) return [];
  const returnSessions = [...new Set(lines.filter((l) => l.session.sessionType === "RETURN").map((l) => l.session.publicId))];
  const audits = returnSessions.length
    ? await prisma.auditLog.findMany({
        where: { action: "RETURN_DISCOUNT_APPLIED", entity: "PaymentSession", entityId: { in: returnSessions } },
        orderBy: { createdAt: "desc" },
        select: { entityId: true, actorName: true },
      })
    : [];
  const givenBy = new Map<string, string>();
  for (const a of audits) if (!givenBy.has(a.entityId)) givenBy.set(a.entityId, a.actorName);

  return lines.map((l) => {
    const isDrop = l.session.sessionType === "RETURN";
    const reason = str(asObj(l.metadata).reason) ?? l.description.replace(/^Drop discount:\s*/i, "").replace(/\s*\(₹.*\)$/, "");
    return row(l.booking, "DROP_DISCOUNT", {
      key: `drop:${l.publicId}`,
      at: isDrop ? (l.session.completedAt ?? l.createdAt) : l.createdAt,
      // A discount line is negative; an edit lowering it is positive (shown negative here)
      amount: -num(l.amount),
      gst: -num(l.gstAmount) || null,
      reason,
      givenBy: (isDrop && givenBy.get(l.session.publicId)) || l.actor.name,
      source: isDrop ? "Drop bill" : "Drop edit (change)",
    });
  });
}

// ── Pickup discount ─────────────────────────────────────────────────────────

async function loadPickupDiscounts(scope: Scope, range: Range): Promise<WaiverRow[]> {
  // The record lives in Booking.pricingSnapshot (JSON): find the bookings by its appliedAt
  const hits = await prisma.$queryRaw<Array<{ id: number }>>`
    SELECT id FROM "Booking"
    WHERE "deletedAt" IS NULL
      AND jsonb_typeof("pricingSnapshot"->'pickupDiscount') = 'object'
      AND (CASE WHEN ("pricingSnapshot"->'pickupDiscount'->>'appliedAt') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                THEN ("pricingSnapshot"->'pickupDiscount'->>'appliedAt')::timestamptz END)
          BETWEEN ${range.start} AND ${range.end}`;
  if (!hits.length) return [];
  const bookings = await prisma.booking.findMany({
    where: { AND: [bookingScopeFromFilters(scope), { id: { in: hits.map((h) => Number(h.id)) } }, { status: { not: "CANCELLED" } }] },
    select: BOOKING_SELECT,
  });
  const recs = bookings.map((b) => ({ b, rec: readPickupDiscount(b.pricingSnapshot) })).filter((x) => x.rec);
  const actorIds = [...new Set(recs.map((x) => x.rec!.appliedById).filter((x): x is number => typeof x === "number"))];
  const actors = new Map(
    (actorIds.length ? await prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]),
  );
  const SOURCE: Record<string, string> = { SESSION: "Pickup bill", LEGACY: "Pickup (legacy)", EDIT: "Pickup edit" };
  return recs
    .map(({ b, rec }) =>
      row(b, "PICKUP_DISCOUNT", {
        key: `pickup:${b.publicId}`,
        at: new Date(rec!.appliedAt),
        amount: num(rec!.amount),
        gst: rec!.gst != null ? num(rec!.gst) : null,
        reason: rec!.reason ?? null,
        givenBy: typeof rec!.appliedById === "number" ? (actors.get(rec!.appliedById) ?? null) : null,
        source: SOURCE[rec!.source] ?? "Pickup",
      }),
    )
    .filter((r) => inRange(r.at, range));
}

// ── Manual discount (booking-time, manager-approved) ────────────────────────

async function loadManualDiscounts(scope: Scope, range: Range): Promise<WaiverRow[]> {
  const when = { gte: range.start, lte: range.end };
  const rows = await prisma.manualDiscount.findMany({
    where: {
      status: "APPROVED",
      booking: { AND: [bookingScopeFromFilters(scope), LIVE_BOOKING] },
      OR: [{ approvedAt: when }, { approvedAt: null, createdAt: when }],
    },
    select: {
      publicId: true,
      amount: true,
      reason: true,
      requiresApproval: true,
      approvedAt: true,
      createdAt: true,
      issuedBy: { select: { name: true } },
      approvedBy: { select: { name: true } },
      booking: { select: BOOKING_SELECT },
    },
  });
  return rows.map((m) =>
    row(m.booking, "MANUAL_DISCOUNT", {
      key: `manual:${m.publicId}`,
      at: m.approvedAt ?? m.createdAt,
      amount: num(m.amount),
      gst: null,
      reason: m.reason,
      givenBy: m.issuedBy.name,
      // Below the branch threshold it is approved automatically (no approver)
      approvedBy: m.requiresApproval ? (m.approvedBy?.name ?? null) : null,
      source: "Manual discount",
    }),
  );
}

// ── Charge override ─────────────────────────────────────────────────────────

async function loadChargeOverrides(scope: Scope, range: Range): Promise<WaiverRow[]> {
  const when = { gte: range.start, lte: range.end };
  const rows = await prisma.chargeOverride.findMany({
    where: {
      status: { in: ["APPROVED", "AUTO_APPROVED"] },
      waivedAmount: { gt: 0 },
      booking: { AND: [bookingScopeFromFilters(scope), LIVE_BOOKING] },
      OR: [{ approvedAt: when }, { approvedAt: null, createdAt: when }],
    },
    select: {
      publicId: true,
      waivedAmount: true,
      reason: true,
      approvedAt: true,
      createdAt: true,
      actor: { select: { name: true } },
      approver: { select: { name: true } },
      chargeEntry: { select: { label: true, chargeType: true } },
      booking: { select: BOOKING_SELECT },
    },
  });
  return rows.map((o) =>
    row(o.booking, "CHARGE_OVERRIDE", {
      key: `override:${o.publicId}`,
      at: o.approvedAt ?? o.createdAt,
      amount: num(o.waivedAmount),
      gst: null,
      reason: `${o.chargeEntry.label || o.chargeEntry.chargeType}: ${o.reason}`,
      givenBy: o.actor.name,
      approvedBy: o.approver?.name ?? null,
      source: "Charge override",
    }),
  );
}

// ── Goodwill refund ─────────────────────────────────────────────────────────

async function loadGoodwillRefunds(scope: Scope, range: Range): Promise<WaiverRow[]> {
  const rows = await prisma.paymentTransaction.findMany({
    where: {
      purpose: { in: REFUND_PURPOSES },
      status: { in: ["COLLECTED", "CONFIRMED"] },
      goodwillAmount: { gt: 0 },
      booking: bookingScopeFromFilters(scope),
      OR: [
        { collectedAt: { gte: range.start, lte: range.end } },
        { collectedAt: null, createdAt: { gte: range.start, lte: range.end } },
      ],
    },
    select: {
      publicId: true,
      idempotencyKey: true,
      purpose: true,
      goodwillAmount: true,
      notes: true,
      collectedAt: true,
      createdAt: true,
      collectedBy: { select: { name: true } },
      booking: { select: BOOKING_SELECT },
    },
  });
  return rows.map((t) =>
    row(t.booking, "GOODWILL_REFUND", {
      key: `goodwill:${t.publicId}`,
      at: t.collectedAt ?? t.createdAt,
      amount: num(t.goodwillAmount),
      gst: null,
      reason: t.notes,
      givenBy: t.collectedBy?.name ?? null,
      source: REFUND_KIND_LABELS[refundKindOf(t.idempotencyKey, t.purpose)],
    }),
  );
}

// ── Report ──────────────────────────────────────────────────────────────────

export async function loadWaiverRows(scope: Scope, range: Range): Promise<WaiverRow[]> {
  const parts = await Promise.all([
    loadLateWaivers(scope, range),
    loadDropDiscounts(scope, range),
    loadPickupDiscounts(scope, range),
    loadManualDiscounts(scope, range),
    loadChargeOverrides(scope, range),
    loadGoodwillRefunds(scope, range),
  ]);
  return sortWaiverRows(parts.flat());
}

export interface WaiversReport {
  summary: WaiverSummary;
  rows: WaiverRow[];
}

export async function buildWaiversReport(f: ReportFilters, opts: { topCustomers?: number } = {}): Promise<WaiversReport> {
  const rows = await loadWaiverRows(f, f);
  return { summary: summarizeWaivers(rows, { topCustomers: opts.topCustomers ?? 10 }), rows };
}
