import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CUSTOMER_HAS_OVERDUE_RENTAL,
  findOverdueRental,
  isOverdueRental,
  overdueCustomerMessage,
  overdueRentalWhere,
  overdueStaffMessage,
  OverdueRentalError,
} from "./overdue-rental.service.js";

// Client, Nov 30 2026: no new booking while the customer has an overdue rental.
const H = 3600000;
const NOW = new Date("2026-11-30T17:30:00Z"); // 11 PM IST
const at = (h: number) => new Date(NOW.getTime() + h * H);

interface Row {
  publicId: string;
  customerId: number;
  status: string;
  endAt: Date;
  requiresManagerConfirmation?: boolean;
  returnedAt?: Date | null;
  regNos?: string[];
}

const row = (over: Partial<Row>): Row => ({
  publicId: "BK_OVERDUE",
  customerId: 7,
  status: "PICKED_UP",
  endAt: at(-18.5),
  requiresManagerConfirmation: false,
  returnedAt: null,
  regNos: ["KA 03 AG 1229"],
  ...over,
});

/** Evaluates overdueRentalWhere against plain rows (what Prisma would return). */
function matchesWhere(w: any, r: Row): boolean {
  if (w.customerId !== r.customerId) return false;
  if (w.status !== r.status) return false;
  if (!(r.endAt.getTime() < w.endAt.lt.getTime())) return false;
  return w.OR.some(
    (c: any) =>
      ("requiresManagerConfirmation" in c && (r.requiresManagerConfirmation ?? false) === c.requiresManagerConfirmation) ||
      ("returnedAt" in c && (r.returnedAt ?? null) === c.returnedAt),
  );
}

function fakeDb(rows: Row[]) {
  return {
    booking: {
      findFirst: async ({ where }: any) => {
        const hits = rows.filter((r) => matchesWhere(where, r)).sort((a, b) => a.endAt.getTime() - b.endAt.getTime());
        const r = hits[0];
        if (!r) return null;
        return {
          publicId: r.publicId,
          endAt: r.endAt,
          customer: { user: { name: "Vyshnav" } },
          items: (r.regNos ?? []).map((regNo) => ({ vehicle: { make: "Maruti", model: "Baleno", regNo } })),
        };
      },
    },
  } as any;
}

test("isOverdueRental: picked up, past due, drop not recorded", () => {
  assert.equal(isOverdueRental(row({}), NOW), true);
  assert.equal(isOverdueRental(row({ endAt: at(2) }), NOW), false, "out but not yet due");
  assert.equal(isOverdueRental(row({ endAt: NOW }), NOW), false, "due exactly now is not past");
  assert.equal(isOverdueRental(row({ status: "RETURNED" }), NOW), false);
  assert.equal(isOverdueRental(row({ status: "CONFIRMED" }), NOW), false);
  assert.equal(
    isOverdueRental(row({ requiresManagerConfirmation: true, returnedAt: at(-1) }), NOW),
    false,
    "drop recorded (awaiting manager) frees the customer",
  );
  assert.equal(isOverdueRental(row({ requiresManagerConfirmation: true, returnedAt: null }), NOW), true, "stale flag");
});

test("overdueRentalWhere matches exactly the rows isOverdueRental flags", () => {
  const rows = [
    row({}),
    row({ endAt: at(3) }),
    row({ status: "RETURNED" }),
    row({ requiresManagerConfirmation: true, returnedAt: at(-1) }),
    row({ requiresManagerConfirmation: true, returnedAt: null }),
    row({ requiresManagerConfirmation: false, returnedAt: at(-1) }),
  ];
  const w = overdueRentalWhere(7, NOW);
  for (const r of rows) assert.equal(matchesWhere(w, r), isOverdueRental(r, NOW), JSON.stringify(r));
  assert.equal(matchesWhere(w, row({ customerId: 8 })), false, "other customers never match");
});

test("findOverdueRental: refusal carries the overdue booking", async () => {
  const err = await findOverdueRental(7, fakeDb([row({})]), NOW);
  assert.ok(err instanceof OverdueRentalError);
  assert.equal(err!.status, 409);
  assert.equal(err!.code, CUSTOMER_HAS_OVERDUE_RENTAL);
  assert.deepEqual(err!.overdueBooking, {
    publicId: "BK_OVERDUE",
    vehicleRegNo: "KA 03 AG 1229",
    endAt: at(-18.5).toISOString(),
  });
  const cust = err!.toJSON("customer");
  assert.equal(cust.success, false);
  assert.equal(cust.code, "CUSTOMER_HAS_OVERDUE_RENTAL");
  // 18.5 h before 11 PM IST on 30 Nov = 4:30 AM IST
  assert.equal(
    cust.message,
    "You still have KA 03 AG 1229 (Maruti Baleno) from a rental that was due back 30 Nov 2026, 4:30 AM. Return it (or ask the branch to extend it) before booking another vehicle.",
  );
  const staff = err!.toJSON("staff");
  assert.equal(
    staff.message,
    "Vyshnav still has KA 03 AG 1229 overdue since 30 Nov 2026, 4:30 AM. Record its drop or extend/swap that rental instead of creating a new booking.",
  );
  assert.deepEqual(staff.overdueBooking, cust.overdueBooking);
});

test("findOverdueRental: no refusal when nothing is overdue", async () => {
  assert.equal(await findOverdueRental(7, fakeDb([]), NOW), null);
  assert.equal(await findOverdueRental(7, fakeDb([row({ endAt: at(5) })]), NOW), null, "not yet due");
  assert.equal(
    await findOverdueRental(7, fakeDb([row({ requiresManagerConfirmation: true, returnedAt: at(-1) })]), NOW),
    null,
    "drop recorded",
  );
  assert.equal(await findOverdueRental(7, fakeDb([row({ customerId: 99 })]), NOW), null, "someone else's");
});

test("findOverdueRental: oldest overdue first, every vehicle named", async () => {
  const err = await findOverdueRental(
    7,
    fakeDb([row({ publicId: "BK_NEW", endAt: at(-1) }), row({ publicId: "BK_OLD", endAt: at(-30), regNos: ["KA01", "KA02"] })]),
    NOW,
  );
  assert.equal(err!.overdueBooking.publicId, "BK_OLD");
  assert.equal(err!.overdueBooking.vehicleRegNo, "KA01, KA02");
});

test("messages tolerate a missing name / model", () => {
  assert.match(overdueStaffMessage("  ", "KA01", NOW), /^This customer still has KA01 overdue since /);
  assert.match(overdueCustomerMessage("KA01", "", NOW), /^You still have KA01 from a rental/);
});
