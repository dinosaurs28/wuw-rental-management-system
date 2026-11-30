/**
 * Pure checks of the Waived & discounted charges report (Nov 30 2026). No database.
 *   cd apps/backend && pnpm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WAIVER_TYPE_LABELS,
  inRange,
  resolveLateWaiver,
  sortWaiverRows,
  summarizeWaivers,
  type DropEditEvent,
  type DropLateState,
  type WaiverRow,
  type WaiverType,
} from "./waivers-rules.js";

const at = (iso: string) => new Date(iso);
const drop = (o: Partial<DropLateState> = {}): DropLateState => ({
  at: at("2026-11-24T08:00:00Z"),
  waived: true,
  amount: 5400,
  reason: "Customer booked other vehicle",
  by: "Ravi",
  source: "Drop bill",
  ...o,
});
const edit = (o: Partial<DropEditEvent>): DropEditEvent => ({
  at: at("2026-11-25T08:00:00Z"),
  by: "Manager",
  changedWaiver: true,
  waiveReason: null,
  lateBefore: null,
  lateAfter: null,
  ...o,
});

let n = 0;
const wr = (o: Partial<WaiverRow> & { type: WaiverType }): WaiverRow => ({
  key: `k${++n}`,
  at: at("2026-11-24T08:00:00Z"),
  branchName: "A",
  branchPublicId: "brA",
  bookingPublicId: "B1",
  customerPublicId: "c1",
  customerName: "Asha",
  customerPhone: "9000000001",
  vehicleRegNo: "KA01",
  typeLabel: WAIVER_TYPE_LABELS[o.type],
  amount: 0,
  gst: null,
  reason: null,
  givenBy: "Ravi",
  approvedBy: null,
  source: "Drop bill",
  ...o,
});

test("late waiver given at the drop stands (one row however often the bill was recomputed)", () => {
  const w = resolveLateWaiver(drop(), []);
  assert.deepEqual(w, { at: drop().at, amount: 5400, reason: "Customer booked other vehicle", by: "Ravi", source: "Drop bill" });
});

test("no waiver at the drop and no edits → nothing", () => {
  assert.equal(resolveLateWaiver(drop({ waived: false }), []), null);
  assert.equal(resolveLateWaiver(null, []), null);
});

test("an edit that removes the waiver cancels it", () => {
  assert.equal(resolveLateWaiver(drop(), [edit({ waiveReason: null })]), null);
});

test("an edit that doesn't touch the waiver changes nothing", () => {
  const w = resolveLateWaiver(drop(), [edit({ changedWaiver: false, waiveReason: null })]);
  assert.equal(w?.amount, 5400);
  assert.equal(w?.by, "Ravi");
});

test("an edit that only changes the reason keeps the giver, amount and date", () => {
  const w = resolveLateWaiver(drop(), [edit({ waiveReason: "Goodwill" })]);
  assert.deepEqual([w?.by, w?.amount, w?.reason, w?.at.toISOString()], ["Ravi", 5400, "Goodwill", drop().at.toISOString()]);
});

test("an edit that adds a waiver: amount = late charge the edit took off, dated and attributed to the edit", () => {
  const e = edit({ waiveReason: "Traffic jam", lateBefore: 600, lateAfter: 0, by: "Meena", at: at("2026-11-26T05:00:00Z") });
  const w = resolveLateWaiver(drop({ waived: false, amount: 0, reason: null }), [e]);
  assert.deepEqual(w, { at: e.at, amount: 600, reason: "Traffic jam", by: "Meena", source: "Drop edit" });
});

test("an edit-added waiver with no late line in its money → amount not tracked (null), never estimated", () => {
  const w = resolveLateWaiver(drop({ waived: false }), [edit({ waiveReason: "x" })]);
  assert.equal(w?.amount, null);
});

test("removed then waived again by later edits: the last edit gives it; edits are applied oldest first", () => {
  const e1 = edit({ at: at("2026-11-25T08:00:00Z"), waiveReason: null });
  const e2 = edit({ at: at("2026-11-27T08:00:00Z"), waiveReason: "Again", lateBefore: 5400, lateAfter: 0, by: "BM" });
  const w = resolveLateWaiver(drop(), [e2, e1]);
  assert.deepEqual([w?.by, w?.amount, w?.at.toISOString()], ["BM", 5400, e2.at.toISOString()]);
});

test("summary: totals overall, by type (fixed order), by staff and top customers", () => {
  const rows = [
    wr({ type: "LATE_FEE_WAIVED", amount: 5400, givenBy: "Ravi", bookingPublicId: "B1" }),
    wr({ type: "DROP_DISCOUNT", amount: 3900, givenBy: "Ravi", bookingPublicId: "B1" }),
    wr({ type: "PICKUP_DISCOUNT", amount: 118, givenBy: "Meena", bookingPublicId: "B2", customerPublicId: "c2", customerName: "Bala" }),
    wr({ type: "LATE_FEE_WAIVED", amount: null, givenBy: "Meena", bookingPublicId: "B3", customerPublicId: "c2", customerName: "Bala" }),
    wr({ type: "DROP_DISCOUNT", amount: -100, givenBy: "BM", bookingPublicId: "B1" }),
  ];
  const s = summarizeWaivers(rows);
  assert.equal(s.total, 5400 + 3900 + 118 - 100);
  assert.equal(s.count, 5);
  assert.equal(s.bookings, 3);
  assert.equal(s.customers, 2);
  assert.equal(s.notTracked, 1);
  assert.deepEqual(
    s.byType.map((g) => [g.key, g.count, g.amount, g.notTracked]),
    [
      ["LATE_FEE_WAIVED", 2, 5400, 1],
      ["DROP_DISCOUNT", 2, 3800, 0],
      ["PICKUP_DISCOUNT", 1, 118, 0],
    ],
  );
  assert.deepEqual(s.byStaff.map((g) => [g.label, g.count, g.amount]), [["Ravi", 2, 9300], ["Meena", 2, 118], ["BM", 1, -100]]);
  assert.deepEqual(s.byCustomer.map((g) => [g.label, g.bookings, g.count, g.amount, g.phone]), [
    ["Asha", 1, 3, 9200, "9000000001"],
    ["Bala", 2, 2, 118, "9000000001"],
  ]);
  // byType amounts add up to the total
  assert.equal(s.byType.reduce((a, g) => a + g.amount, 0), s.total);
});

test("top customers are capped", () => {
  const rows = Array.from({ length: 15 }, (_, i) => wr({ type: "DROP_DISCOUNT", amount: i + 1, customerPublicId: `c${i}`, customerName: `C${i}` }));
  const s = summarizeWaivers(rows, { topCustomers: 3 });
  assert.deepEqual(s.byCustomer.map((c) => c.amount), [15, 14, 13]);
  assert.equal(s.customers, 15);
});

test("money is rounded to paise", () => {
  const s = summarizeWaivers([wr({ type: "DROP_DISCOUNT", amount: 0.1 }), wr({ type: "DROP_DISCOUNT", amount: 0.2 })]);
  assert.equal(s.total, 0.3);
});

test("rows sort newest first; range check is inclusive", () => {
  const a = wr({ type: "DROP_DISCOUNT", at: at("2026-11-01T00:00:00Z") });
  const b = wr({ type: "DROP_DISCOUNT", at: at("2026-11-02T00:00:00Z") });
  assert.deepEqual(sortWaiverRows([a, b]).map((r) => r.key), [b.key, a.key]);
  const range = { start: at("2026-11-01T00:00:00Z"), end: at("2026-11-02T00:00:00Z") };
  assert.equal(inRange(a.at, range), true);
  assert.equal(inRange(b.at, range), true);
  assert.equal(inRange(at("2026-11-02T00:00:00.001Z"), range), false);
  assert.equal(inRange(null, range), false);
});
