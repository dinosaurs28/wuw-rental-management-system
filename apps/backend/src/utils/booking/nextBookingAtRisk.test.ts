/**
 * "Next booking at risk" rule: which (overdue rental, next booking) pairs are
 * at risk, the 24 h window edges, the dedupe key and the message.
 *   cd apps/backend && pnpm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AT_RISK_WINDOW_MS,
  atRiskDedupeKey,
  atRiskMessage,
  atRiskRepeatKey,
  isRepeatHour,
  atRiskTimeLabel,
  findAtRiskPairs,
  isNextBookingInWindow,
  isOverdueAndOut,
  nextBookingCandidatesWhere,
  overdueOutWhere,
  type AtRiskNextBooking,
  type AtRiskOverdueRental,
} from "./nextBookingAtRisk.js";

const HOUR = 60 * 60 * 1000;
// 29 Nov 2026 06:00 IST
const NOW = new Date("2026-11-29T00:30:00.000Z");
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);

const overdue = (o: Partial<AtRiskOverdueRental> = {}): AtRiskOverdueRental => ({
  id: 1,
  publicId: "OVERDUE00001",
  status: "PICKED_UP",
  customerId: 10,
  startAt: at(-72 * HOUR),
  endAt: at(-16 * HOUR),
  requiresManagerConfirmation: false,
  returnedAt: null,
  vehicleIds: [100],
  ...o,
});

const next = (n: Partial<AtRiskNextBooking> = {}): AtRiskNextBooking => ({
  id: 2,
  publicId: "NEXTBOOKING2",
  status: "CONFIRMED",
  customerId: 20,
  startAt: at(5 * HOUR),
  deletedAt: null,
  vehicleIds: [100],
  ...n,
});

test("overdue + same car booked by another customer in 5 h → at risk", () => {
  const pairs = findAtRiskPairs([overdue()], [next()], NOW);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0]!.vehicleId, 100);
  assert.equal(pairs[0]!.next.publicId, "NEXTBOOKING2");
});

test("window edges: exactly 24 h is in, a millisecond over is out, already started is in", () => {
  assert.equal(AT_RISK_WINDOW_MS, 24 * HOUR);
  assert.equal(isNextBookingInWindow(next({ startAt: at(24 * HOUR) }), NOW), true);
  assert.equal(isNextBookingInWindow(next({ startAt: at(24 * HOUR + 1) }), NOW), false);
  assert.equal(isNextBookingInWindow(next({ startAt: at(30 * HOUR) }), NOW), false, "30 h away");
  assert.equal(isNextBookingInWindow(next({ startAt: at(-2 * HOUR) }), NOW), true, "start already passed");
  assert.equal(findAtRiskPairs([overdue()], [next({ startAt: at(30 * HOUR) })], NOW).length, 0);
  assert.equal(findAtRiskPairs([overdue()], [next({ startAt: at(-2 * HOUR) })], NOW).length, 1);
});

test("overdue edges: endAt must have passed; not-yet-due is not at risk", () => {
  assert.equal(isOverdueAndOut(overdue({ endAt: at(-1) }), NOW), true);
  assert.equal(isOverdueAndOut(overdue({ endAt: NOW }), NOW), false, "due exactly now");
  assert.equal(isOverdueAndOut(overdue({ endAt: at(HOUR) }), NOW), false, "not due yet");
  assert.equal(findAtRiskPairs([overdue({ endAt: at(HOUR) })], [next()], NOW).length, 0);
});

test("drop recorded (awaiting manager confirmation) → not at risk", () => {
  const dropped = overdue({ requiresManagerConfirmation: true, returnedAt: at(-HOUR) });
  assert.equal(isOverdueAndOut(dropped, NOW), false);
  assert.equal(findAtRiskPairs([dropped], [next()], NOW).length, 0);
  // Flag alone without a returnedAt is not a recorded drop.
  assert.equal(isOverdueAndOut(overdue({ requiresManagerConfirmation: true, returnedAt: null }), NOW), true);
});

test("status filters: only PICKED_UP overdue and CONFIRMED next", () => {
  for (const status of ["RETURNED", "CONFIRMED", "CANCELLED"]) {
    assert.equal(findAtRiskPairs([overdue({ status })], [next()], NOW).length, 0, `overdue ${status}`);
  }
  for (const status of ["PICKED_UP", "HOLD", "CANCELLED", "RETURNED", "HOLD_EXPIRED"]) {
    assert.equal(findAtRiskPairs([overdue()], [next({ status })], NOW).length, 0, `next ${status}`);
  }
  assert.equal(findAtRiskPairs([overdue()], [next({ deletedAt: at(-HOUR) })], NOW).length, 0, "deleted");
});

test("different car, same customer, same booking or an earlier booking → not at risk", () => {
  assert.equal(findAtRiskPairs([overdue()], [next({ vehicleIds: [101] })], NOW).length, 0, "other car");
  assert.equal(findAtRiskPairs([overdue()], [next({ customerId: 10 })], NOW).length, 0, "same customer");
  assert.equal(findAtRiskPairs([overdue()], [next({ id: 1 })], NOW).length, 0, "same booking");
  assert.equal(
    findAtRiskPairs([overdue()], [next({ startAt: at(-80 * HOUR) })], NOW).length,
    0,
    "starts before the overdue rental started",
  );
});

test("multi-vehicle rentals match on any shared car; pairs sorted by next start", () => {
  const pairs = findAtRiskPairs(
    [overdue({ vehicleIds: [100, 200] })],
    [
      next({ id: 3, publicId: "LATER0000003", startAt: at(10 * HOUR), vehicleIds: [200] }),
      next({ id: 2, publicId: "SOONER000002", startAt: at(2 * HOUR), vehicleIds: [300, 100] }),
    ],
    NOW,
  );
  assert.deepEqual(
    pairs.map((p) => [p.next.publicId, p.vehicleId]),
    [
      ["SOONER000002", 100],
      ["LATER0000003", 200],
    ],
  );
});

test("dedupe key changes when endAt (extension) or the next start moves", () => {
  const o = overdue();
  const n = next();
  const k = atRiskDedupeKey({ overdue: o, next: n });
  assert.equal(k, atRiskDedupeKey({ overdue: { ...o }, next: { ...n } }), "stable");
  assert.notEqual(k, atRiskDedupeKey({ overdue: { ...o, endAt: at(-HOUR) }, next: n }), "extension");
  assert.notEqual(k, atRiskDedupeKey({ overdue: o, next: { ...n, startAt: at(6 * HOUR) } }), "moved");
  assert.ok(k.startsWith("at-risk:OVERDUE00001:"));
});

test("repeats: a new key every 3 h, held from 11 PM to 7 AM IST", () => {
  const t = new Date("2026-12-30T06:00:00.000Z");
  const later = (h: number) => new Date(t.getTime() + h * HOUR);
  assert.equal(atRiskRepeatKey("k", t), atRiskRepeatKey("k", later(2.9)));
  assert.notEqual(atRiskRepeatKey("k", t), atRiskRepeatKey("k", later(3)));
  assert.notEqual(atRiskRepeatKey("k", t), "k", "never the first alert's key");
  assert.equal(isRepeatHour(new Date("2026-12-30T07:00:00+05:30")), true);
  assert.equal(isRepeatHour(new Date("2026-12-30T22:59:00+05:30")), true);
  assert.equal(isRepeatHour(new Date("2026-12-30T23:00:00+05:30")), false);
  assert.equal(isRepeatHour(new Date("2026-12-30T06:59:00+05:30")), false);
});

test("message: IST times, the real Baleno case", () => {
  const dueBack = new Date("2026-11-28T09:08:00.000Z"); // 2:38 PM IST
  const nextStart = new Date("2026-11-29T03:00:00.000Z"); // 8:30 AM IST
  assert.equal(atRiskTimeLabel(dueBack), "28 Nov 2:38 PM");
  assert.equal(atRiskTimeLabel(nextStart), "29 Nov 8:30 AM");
  const msg = atRiskMessage({
    regNo: "KA 03 AG 1229",
    vehicleName: "Maruti Baleno",
    overdueEndAt: dueBack,
    nextCustomerName: "Ravi Kumar",
    nextStartAt: nextStart,
    now: new Date("2026-11-28T12:00:00.000Z"),
  });
  assert.equal(msg.title, "Next booking at risk");
  assert.equal(
    msg.body,
    "KA 03 AG 1229 (Maruti Baleno) is overdue — due back 28 Nov 2:38 PM — and is booked by Ravi Kumar from 29 Nov 8:30 AM. Arrange a swap or contact the renter.",
  );
  const late = atRiskMessage({
    regNo: null,
    vehicleName: null,
    overdueEndAt: dueBack,
    nextCustomerName: null,
    nextStartAt: nextStart,
    now: new Date("2026-11-29T03:30:00.000Z"),
  });
  assert.match(late.body, /^Vehicle is overdue .* booked by another customer since 29 Nov 8:30 AM\./);
});

test("prisma filters mirror the rule", () => {
  const o = overdueOutWhere(NOW);
  assert.equal(o.status, "PICKED_UP");
  assert.deepEqual(o.endAt, { lt: NOW });
  assert.deepEqual(o.OR, [{ requiresManagerConfirmation: false }, { returnedAt: null }]);
  const n = nextBookingCandidatesWhere([100], NOW);
  assert.equal(n.status, "CONFIRMED");
  assert.deepEqual(n.startAt, { lte: at(24 * HOUR) });
  assert.deepEqual(n.items, { some: { vehicleId: { in: [100] } } });
});
