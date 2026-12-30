/**
 * Pure checks of the listing rule (vehicleEligibility.ts): statuses, the
 * insurance-day boundary in Asia/Kolkata, hidden reasons, reg-no matching,
 * the blocking rule with the 3 h turnaround and drop release — and the pickup readiness rule
 * (outForRental.ts). No database.
 *   cd apps/backend && pnpm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LISTABLE_STATUSES,
  automaticGraceMinutes,
  bookingBlocksWindow,
  bookingOverlapsWindow,
  insuranceValidFrom,
  isDropRecorded,
  isInsuranceValid,
  isListableStatus,
  isListableVehicle,
  listableVehicleWhere,
  normalizeRegNo,
  regNoMatches,
  turnaroundMsFor,
  vehicleHiddenReasons,
} from "./vehicleEligibility.js";
import { BOOKING_TURNAROUND_HOURS, BOOKING_TURNAROUND_MS, MONTHLY_RENEWAL_BUFFER_HOURS, isMonthlyRental, windowsConflictWithTurnaround } from "@repo/schemas";
import { VEHICLE_NOT_READY, VEHICLE_STILL_OUT, pickupRefusalFor } from "./outForRental.js";

const ist = (iso: string) => new Date(`${iso}+05:30`);

test("listable statuses: AVAILABLE and OUT_FOR_RENTAL only", () => {
  assert.deepEqual([...LISTABLE_STATUSES].sort(), ["AVAILABLE", "OUT_FOR_RENTAL"]);
  assert.equal(isListableStatus("AVAILABLE"), true);
  assert.equal(isListableStatus("OUT_FOR_RENTAL"), true);
  for (const s of ["MAINTENANCE", "INACTIVE", "MANAGER_REPORTED", "", null, undefined]) {
    assert.equal(isListableStatus(s), false, String(s));
  }
});

test("insuranceValidFrom is the start of the IST day, whatever the time", () => {
  assert.equal(insuranceValidFrom(ist("2026-10-15T00:00:00")).toISOString(), ist("2026-10-15T00:00:00").toISOString());
  assert.equal(insuranceValidFrom(ist("2026-10-15T23:59:59")).toISOString(), ist("2026-10-15T00:00:00").toISOString());
  // 20:00 UTC on the 14th is 01:30 on the 15th in IST
  assert.equal(insuranceValidFrom(new Date("2026-10-14T20:00:00Z")).toISOString(), ist("2026-10-15T00:00:00").toISOString());
});

test("insurance is valid through the end of its expiry day (IST)", () => {
  // The BM form saves local midnight of the expiry date
  const expiry = ist("2026-10-15T00:00:00");
  assert.equal(isInsuranceValid(expiry, ist("2026-10-14T12:00:00")), true, "day before");
  assert.equal(isInsuranceValid(expiry, ist("2026-10-15T00:00:00")), true, "expiry day, midnight");
  assert.equal(isInsuranceValid(expiry, ist("2026-10-15T09:30:00")), true, "expiry day, morning (was hidden before)");
  assert.equal(isInsuranceValid(expiry, ist("2026-10-15T23:59:59")), true, "expiry day, last second");
  assert.equal(isInsuranceValid(expiry, ist("2026-10-16T00:00:00")), false, "day after");

  // A date stored as UTC midnight (05:30 IST) is the same IST day
  const utcMidnight = new Date("2026-10-15T00:00:00Z");
  assert.equal(isInsuranceValid(utcMidnight, ist("2026-10-15T22:00:00")), true);
  assert.equal(isInsuranceValid(utcMidnight, ist("2026-10-16T00:00:01")), false);

  // Strings (JSON) work; missing / invalid dates are never valid
  assert.equal(isInsuranceValid("2026-10-15T00:00:00+05:30", ist("2026-10-15T18:00:00")), true);
  assert.equal(isInsuranceValid(null, ist("2026-10-15T18:00:00")), false);
  assert.equal(isInsuranceValid("not a date", ist("2026-10-15T18:00:00")), false);
});

test("listableVehicleWhere mirrors isListableVehicle", () => {
  const now = ist("2026-10-15T15:00:00");
  assert.deepEqual(listableVehicleWhere(now), {
    deletedAt: null,
    status: { in: LISTABLE_STATUSES },
    insuranceExpiry: { gte: ist("2026-10-15T00:00:00") },
  });

  const car = { status: "AVAILABLE", insuranceExpiry: ist("2026-10-15T00:00:00"), deletedAt: null };
  assert.equal(isListableVehicle(car, now), true);
  assert.equal(isListableVehicle({ ...car, status: "OUT_FOR_RENTAL" }, now), true, "out on a rental: listed for later dates");
  assert.equal(isListableVehicle({ ...car, status: "MANAGER_REPORTED" }, now), false);
  assert.equal(isListableVehicle({ ...car, status: "MAINTENANCE" }, now), false);
  assert.equal(isListableVehicle({ ...car, deletedAt: ist("2026-10-01T10:00:00") }, now), false);
  assert.equal(isListableVehicle({ ...car, insuranceExpiry: ist("2026-10-14T00:00:00") }, now), false);
});

test("vehicleHiddenReasons: every rule that keeps a car from customers", () => {
  const now = ist("2026-10-15T15:00:00");
  const ok = { status: "AVAILABLE", insuranceExpiry: ist("2026-12-31T00:00:00"), onActiveRental: false, rent24Hour: 1500 };
  assert.deepEqual(vehicleHiddenReasons(ok, now), []);

  // Out on a rental (the system's status) is listed; set by hand it is not
  assert.deepEqual(vehicleHiddenReasons({ ...ok, status: "OUT_FOR_RENTAL", onActiveRental: true }, now), []);
  assert.deepEqual(vehicleHiddenReasons({ ...ok, status: "OUT_FOR_RENTAL" }, now), ["MANUAL_OUT_FOR_RENTAL"]);

  assert.deepEqual(vehicleHiddenReasons({ ...ok, status: "MANAGER_REPORTED" }, now), ["DAMAGE_REVIEW_PENDING"]);
  assert.deepEqual(vehicleHiddenReasons({ ...ok, status: "MAINTENANCE" }, now), ["STATUS_MAINTENANCE"]);
  assert.deepEqual(vehicleHiddenReasons({ ...ok, status: "INACTIVE" }, now), ["STATUS_INACTIVE"]);
  assert.deepEqual(vehicleHiddenReasons({ ...ok, insuranceExpiry: ist("2026-10-15T00:00:00") }, now), [], "expiry day still valid");
  assert.deepEqual(vehicleHiddenReasons({ ...ok, insuranceExpiry: ist("2026-10-14T00:00:00") }, now), ["INSURANCE_EXPIRED"]);
  assert.deepEqual(vehicleHiddenReasons({ ...ok, rent24Hour: 0 }, now), ["NO_PRICE"]);
  assert.deepEqual(vehicleHiddenReasons({ ...ok, rent24Hour: null }, now), ["NO_PRICE"]);
  // Out on a rental past its return: no window is free until it is back
  assert.deepEqual(
    vehicleHiddenReasons({ ...ok, status: "OUT_FOR_RENTAL", onActiveRental: true, overdueRental: true }, now),
    ["OVERDUE_RETURN"],
  );

  // Several at once, status first
  assert.deepEqual(
    vehicleHiddenReasons({ status: "MAINTENANCE", insuranceExpiry: null, onActiveRental: false, rent24Hour: null }, now),
    ["STATUS_MAINTENANCE", "INSURANCE_EXPIRED", "NO_PRICE"],
  );
});

test("normalizeRegNo: upper case, letters and digits only", () => {
  assert.equal(normalizeRegNo("ka 20 ab-1234"), "KA20AB1234");
  assert.equal(normalizeRegNo(" KA-20.AB 1234 "), "KA20AB1234");
  assert.equal(normalizeRegNo(""), "");
  assert.equal(normalizeRegNo(null), "");
  assert.equal(normalizeRegNo(undefined), "");
});

test("regNoMatches: partial, case-insensitive, spaces / hyphens ignored", () => {
  const reg = "KA 20 AB-1234";
  for (const q of ["ka20ab1234", "KA-20", "20 ab", "ab1234", "1234", "B-12", "a"]) {
    assert.equal(regNoMatches(reg, q), true, q);
  }
  for (const q of ["KA21", "12345", "MH"]) {
    assert.equal(regNoMatches(reg, q), false, q);
  }
  // A query with nothing to match on matches nothing (not everything)
  assert.equal(regNoMatches(reg, ""), false);
  assert.equal(regNoMatches(reg, " - "), false);
  assert.equal(regNoMatches(null, "KA"), false);
});

test("bookingBlocksWindow: CONFIRMED keeps a 3 h turnaround after its return", () => {
  const now = ist("2026-10-15T09:00:00");
  const b = { status: "CONFIRMED", startAt: ist("2026-10-16T10:00:00"), endAt: ist("2026-10-17T10:00:00") };
  const block = (s: string, e: string) => bookingBlocksWindow(b, ist(s), ist(e), now, null);
  assert.equal(block("2026-10-17T09:00:00", "2026-10-18T09:00:00"), true, "overlap");
  assert.equal(block("2026-10-17T10:00:00", "2026-10-18T10:00:00"), true, "back to back: inside the turnaround");
  assert.equal(block("2026-10-17T12:59:00", "2026-10-18T12:00:00"), true, "a minute short of 3 h");
  assert.equal(block("2026-10-17T13:00:00", "2026-10-18T13:00:00"), false, "3 h after the return");
});

test("bookingBlocksWindow: a new booking must end 3 h before an existing pickup", () => {
  const now = ist("2026-10-15T09:00:00");
  const b = { status: "CONFIRMED", startAt: ist("2026-10-16T10:00:00"), endAt: ist("2026-10-17T10:00:00") };
  const block = (s: string, e: string) => bookingBlocksWindow(b, ist(s), ist(e), now, null);
  assert.equal(block("2026-10-15T10:00:00", "2026-10-16T10:00:00"), true, "ends at its start");
  assert.equal(block("2026-10-15T10:00:00", "2026-10-16T07:01:00"), true, "2 h 59 min before");
  assert.equal(block("2026-10-15T10:00:00", "2026-10-16T07:00:00"), false, "exactly 3 h before");
});

test("bookingBlocksWindow: turnaround is max(3 h, automatic grace) and can be overridden", () => {
  const now = ist("2026-10-15T09:00:00");
  const b = { status: "CONFIRMED", startAt: ist("2026-10-16T10:00:00"), endAt: ist("2026-10-17T10:00:00") };
  const after = (s: string, grace: number | null, t?: number) =>
    bookingBlocksWindow(b, ist(s), ist("2026-10-18T18:00:00"), now, grace, t);
  assert.equal(after("2026-10-17T13:00:00", 30), false, "30 min grace sits inside the 3 h");
  assert.equal(after("2026-10-17T13:00:00", 240), true, "a 4 h grace is longer");
  assert.equal(after("2026-10-17T14:00:00", 240), false);
  assert.equal(after("2026-10-17T12:00:00", null, 2 * 60 * 60 * 1000), false, "a 2 h override (extension swap)");
  assert.equal(after("2026-10-17T10:00:00", null, 0), false, "no turnaround: back to back is fine");
});

test("bookingBlocksWindow: live HOLD rows keep the turnaround; expired ones and other statuses never block", () => {
  const now = ist("2026-10-15T09:00:00");
  const hold = {
    status: "HOLD",
    startAt: ist("2026-10-16T10:00:00"),
    endAt: ist("2026-10-17T10:00:00"),
    holdExpiresAt: ist("2026-10-15T09:10:00"),
  };
  assert.equal(bookingBlocksWindow(hold, ist("2026-10-17T11:00:00"), ist("2026-10-18T11:00:00"), now, null), true, "inside the 3 h after");
  assert.equal(bookingBlocksWindow(hold, ist("2026-10-15T10:00:00"), ist("2026-10-16T08:00:00"), now, null), true, "inside the 3 h before");
  assert.equal(bookingBlocksWindow(hold, ist("2026-10-17T13:00:00"), ist("2026-10-18T13:00:00"), now, null), false);
  const expired = { ...hold, holdExpiresAt: ist("2026-10-15T08:59:00") };
  assert.equal(bookingBlocksWindow(expired, ist("2026-10-16T12:00:00"), ist("2026-10-16T13:00:00"), now, null), false);
  assert.equal(bookingBlocksWindow({ ...hold, holdExpiresAt: null }, ist("2026-10-16T12:00:00"), ist("2026-10-16T13:00:00"), now, null), false);
  for (const status of ["RETURNED", "CANCELLED", "HOLD_EXPIRED"]) {
    assert.equal(bookingBlocksWindow({ ...hold, status }, ist("2026-10-16T12:00:00"), ist("2026-10-16T13:00:00"), now, null), false, status);
  }
});

test("bookingOverlapsWindow: a car out on a rental is busy until its return + max(3 h, grace)", () => {
  const now = ist("2026-10-15T09:00:00");
  const out = { status: "PICKED_UP", startAt: ist("2026-10-14T10:00:00"), endAt: ist("2026-10-15T10:00:00") };
  const block = (s: string, grace: number | null) =>
    bookingOverlapsWindow(out, ist(s), ist("2026-10-16T18:00:00"), now, grace);
  assert.equal(block("2026-10-15T10:00:00", null), true, "a pickup at the return time is inside the turnaround");
  assert.equal(block("2026-10-15T12:59:00", 30), true);
  assert.equal(block("2026-10-15T13:00:00", null), false, "from 3 h after the return");
  assert.equal(block("2026-10-15T13:00:00", 30), false, "30 min grace sits inside the 3 h");
  assert.equal(block("2026-10-15T13:00:00", 240), true, "a longer automatic grace wins");
  assert.equal(block("2026-10-15T08:00:00", 0), true, "overlaps the rental");
  // Picked up early: busy now whatever its scheduled start
  const early = { ...out, startAt: ist("2026-10-16T08:00:00"), endAt: ist("2026-10-17T08:00:00") };
  assert.equal(bookingOverlapsWindow(early, ist("2026-10-15T12:00:00"), ist("2026-10-15T20:00:00"), now, 0), true);
});

test("bookingBlocksWindow: a car out on a rental can't be booked for any dates until its drop is recorded", () => {
  const now = ist("2026-12-30T01:38:00");
  // The KA 03 AM 3006 case: due 9 AM, booked for noon while still out, came back 1:50 PM
  const out = { status: "PICKED_UP", startAt: ist("2026-12-27T09:00:00"), endAt: ist("2026-12-30T09:00:00") };
  assert.equal(bookingBlocksWindow(out, ist("2026-12-30T12:00:00"), ist("2026-12-30T22:00:00"), now, null), true);
  assert.equal(bookingBlocksWindow(out, ist("2027-01-20T12:00:00"), ist("2027-01-21T12:00:00"), now, null), true, "weeks ahead");
  const dropped = { ...out, requiresManagerConfirmation: true, returnedAt: ist("2026-12-30T01:00:00") };
  assert.equal(bookingBlocksWindow(dropped, ist("2026-12-30T12:00:00"), ist("2026-12-30T22:00:00"), now, null), false);
  // Not picked up yet: still only its own dates
  const confirmed = { ...out, status: "CONFIRMED", startAt: ist("2027-01-02T09:00:00"), endAt: ist("2027-01-03T09:00:00") };
  assert.equal(bookingBlocksWindow(confirmed, ist("2026-12-30T12:00:00"), ist("2026-12-31T12:00:00"), now, null), false);
});

test("bookingBlocksWindow: an overdue rental blocks every window until the drop is recorded", () => {
  const now = ist("2026-10-15T12:00:00");
  const overdue = { status: "PICKED_UP", startAt: ist("2026-10-14T10:00:00"), endAt: ist("2026-10-15T10:00:00") };
  assert.equal(bookingBlocksWindow(overdue, ist("2026-10-20T10:00:00"), ist("2026-10-21T10:00:00"), now, 15), true);
  assert.equal(bookingBlocksWindow(overdue, ist("2026-11-01T10:00:00"), ist("2026-11-02T10:00:00"), now, null), true);
  assert.equal(
    bookingBlocksWindow({ ...overdue, requiresManagerConfirmation: false }, ist("2026-10-15T12:30:00"), ist("2026-10-15T20:00:00"), now, null),
    true,
  );
});

test("bookingBlocksWindow: once fleet records the drop the car is free at once (even before the manager confirms)", () => {
  const now = ist("2026-10-15T09:00:00");
  // Returned early and sent to the manager: no turnaround from the scheduled return
  const dropped = {
    status: "PICKED_UP",
    startAt: ist("2026-10-14T10:00:00"),
    endAt: ist("2026-10-15T18:00:00"),
    requiresManagerConfirmation: true,
    returnedAt: ist("2026-10-15T08:45:00"),
  };
  assert.equal(isDropRecorded(dropped), true);
  assert.equal(bookingBlocksWindow(dropped, ist("2026-10-15T09:30:00"), ist("2026-10-16T09:30:00"), now, 30), false);
  // Overdue, then dropped: released too
  const lateNow = ist("2026-10-16T09:00:00");
  assert.equal(bookingBlocksWindow(dropped, ist("2026-10-16T09:30:00"), ist("2026-10-17T09:30:00"), lateNow, null), false);
  // RETURNED (drop completed) never blocks
  assert.equal(bookingBlocksWindow({ ...dropped, status: "RETURNED" }, ist("2026-10-15T09:30:00"), ist("2026-10-16T09:30:00"), now, null), false);
  // The pickup-side flag on a CONFIRMED booking is not a drop
  assert.equal(isDropRecorded({ status: "CONFIRMED", requiresManagerConfirmation: true }), false);
  // A flag left on by a pickup sent to the manager (no drop, no returnedAt): the car is out
  const staleFlag = { ...dropped, returnedAt: null };
  assert.equal(isDropRecorded(staleFlag), false);
  assert.equal(bookingBlocksWindow(staleFlag, ist("2026-10-15T09:30:00"), ist("2026-10-16T09:30:00"), now, null), true);
});

test("turnaroundMsFor: 3 h, a longer grace, or an override", () => {
  assert.equal(BOOKING_TURNAROUND_HOURS, 3);
  assert.equal(turnaroundMsFor(null), BOOKING_TURNAROUND_MS);
  assert.equal(turnaroundMsFor(120), BOOKING_TURNAROUND_MS);
  assert.equal(turnaroundMsFor(200), 200 * 60_000);
  assert.equal(turnaroundMsFor(30, 0), 30 * 60_000);
  assert.equal(windowsConflictWithTurnaround(0, 10, 10, 20, 0), false, "plain back to back with no turnaround");
  assert.equal(windowsConflictWithTurnaround(0, 10, 12, 20, 3), true);
});

test("automaticGraceMinutes: frozen config, else the branch's, else defaults; AUTOMATIC only", () => {
  const on = { gracePolicyEnabled: true, graceType: "AUTOMATIC" as const, graceMinutes: 30 };
  assert.equal(automaticGraceMinutes(on, null), 30);
  assert.equal(automaticGraceMinutes(null, on), 30, "the live branch config when nothing was frozen");
  assert.equal(automaticGraceMinutes({ graceMinutes: 45 }, on), 45, "each key from the frozen config first");
  assert.equal(automaticGraceMinutes({ ...on, graceType: "MANUAL" }, null), null, "manual grace isn't counted");
  assert.equal(automaticGraceMinutes({ ...on, gracePolicyEnabled: false }, null), null);
  assert.equal(automaticGraceMinutes({ ...on, graceMinutes: 0 }, null), null);
  assert.equal(automaticGraceMinutes(null, null), null, "defaults: grace policy off");
});

test("pickupRefusalFor: only a car that is here and AVAILABLE is handed over", () => {
  const car = { regNo: "KA20AB1234", status: "AVAILABLE", otherRental: null, heldByThisBooking: false };
  assert.equal(pickupRefusalFor(car), null);

  const out = pickupRefusalFor({ ...car, status: "OUT_FOR_RENTAL", otherRental: { awaitingReturnConfirmation: false } });
  assert.equal(out?.code, VEHICLE_STILL_OUT);
  assert.match(out!.message, /still out on another rental/);
  const awaiting = pickupRefusalFor({ ...car, status: "OUT_FOR_RENTAL", otherRental: { awaitingReturnConfirmation: true } });
  assert.equal(awaiting?.code, VEHICLE_STILL_OUT);
  assert.match(awaiting!.message, /waiting for the branch manager's confirmation/);

  for (const [status, words] of [
    ["MANAGER_REPORTED", "in damage review"],
    ["MAINTENANCE", "in maintenance"],
    ["INACTIVE", "inactive"],
    ["OUT_FOR_RENTAL", "marked Out For Rental by the manager"],
  ] as const) {
    const refusal = pickupRefusalFor({ ...car, status });
    assert.equal(refusal?.code, VEHICLE_NOT_READY, status);
    assert.match(refusal!.message, new RegExp(`KA20AB1234 is ${words}`), status);
    assert.match(refusal!.message, /Swap the vehicle/);
  }

  // A retried completion: the car is already out on THIS booking
  assert.equal(pickupRefusalFor({ ...car, status: "OUT_FOR_RENTAL", heldByThisBooking: true }), null);
});

test("bookingOverlapsWindow: a monthly rental keeps the car for the renewal buffer after its due date", () => {
  assert.equal(MONTHLY_RENEWAL_BUFFER_HOURS, 48);
  const now = ist("2026-12-20T10:00:00");
  const monthly = {
    status: "PICKED_UP",
    rentalPeriodType: "MONTHLY",
    startAt: ist("2026-11-26T19:30:00"),
    endAt: ist("2026-12-26T19:30:00"),
  };
  const block = (b: Parameters<typeof bookingOverlapsWindow>[0], s: string, e: string) =>
    bookingOverlapsWindow(b, ist(s), ist(e), now, null);
  assert.equal(block(monthly, "2026-12-26T22:30:00", "2026-12-27T22:30:00"), true, "3 h after the due time: still kept");
  assert.equal(block(monthly, "2026-12-28T19:29:00", "2026-12-29T19:00:00"), true, "a minute short of the buffer");
  assert.equal(block(monthly, "2026-12-28T19:30:00", "2026-12-29T19:30:00"), false, "after the buffer");
  // Upcoming monthly booking: longer only after its return, still 3 h before its pickup
  const upcoming = { ...monthly, status: "CONFIRMED", startAt: ist("2026-12-24T10:00:00"), endAt: ist("2027-01-23T10:00:00") };
  assert.equal(block(upcoming, "2026-12-22T10:00:00", "2026-12-24T07:00:00"), false, "ends 3 h before its pickup");
  assert.equal(block(upcoming, "2027-01-24T10:00:00", "2027-01-25T10:00:00"), true, "the day after it is due");
  // A 30-day rental stored as MULTI_DAY counts; a shorter one keeps the 3 h
  assert.equal(block({ ...monthly, rentalPeriodType: "MULTI_DAY" }, "2026-12-27T10:00:00", "2026-12-28T10:00:00"), true);
  const week = { ...monthly, rentalPeriodType: "MULTI_DAY", startAt: ist("2026-12-19T19:30:00") };
  assert.equal(isMonthlyRental(week), false);
  assert.equal(block(week, "2026-12-26T22:30:00", "2026-12-27T22:30:00"), false);
  // Dropped: free at once
  const dropped = { ...monthly, requiresManagerConfirmation: true, returnedAt: ist("2026-12-20T09:00:00") };
  assert.equal(block(dropped, "2026-12-20T11:00:00", "2026-12-21T11:00:00"), false);
});
