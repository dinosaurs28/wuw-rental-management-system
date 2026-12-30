import { Role } from "@repo/database/client";
import { redis } from "../lib/redisconfig.js";
import { notify, type NotificationRecipient } from "../services/notification/notification.service.js";
import { loadAtRiskPairs, type LoadedAtRiskPair } from "../services/booking/next-booking-at-risk.service.js";
import { isLiveReturnSession } from "../services/booking/overdue-returns.service.js";
import {
  AT_RISK_DEDUPE_TTL_SECONDS,
  AT_RISK_REPEAT_SECONDS,
  atRiskDedupeKey,
  atRiskMessage,
  atRiskRepeatKey,
  isRepeatHour,
} from "../utils/booking/nextBookingAtRisk.js";

/*
 * "Next booking at risk" alert (client, Nov 30 2026). Every 10 minutes, and
 * once at startup: a PICKED_UP rental past its return time whose drop is not
 * recorded, while the same car has a CONFIRMED booking for another customer
 * starting within 24 h (or already due), alerts the branch's managers (web /
 * BM inbox) and Fleet staff (inbox + Expo push in the Fleet app) so they can
 * arrange a swap before the next customer arrives. Rule:
 * utils/booking/nextBookingAtRisk.ts.
 *
 * First alert once per (overdue booking + its endAt, next booking + its
 * startAt) pair, then again every 3 h (7 AM – 11 PM IST) while the pair is still
 * at risk (client, Dec 30 2026: one alert was missed). Redis SET NX with a TTL
 * claims each send, so restarts and several processes don't double it; the notification's (userId, dedupeKey) unique key is the
 * second guard. An extension or a moved booking makes a new pair, alerted
 * again only while it is still at risk.
 *
 * Reuses the RETURN_OVERDUE notification type (no enum migration); the
 * notification links to the overdue booking.
 *
 * NEXT_BOOKING_AT_RISK_ALERTS=false turns it off.
 */

const DEFAULT_INTERVAL_MIN = 10;
const REDIS_PREFIX = "notify:";

let intervalHandle: ReturnType<typeof setInterval> | null = null;
let running = false;

const STAFF_AND_MANAGER: Role[] = [Role.STAFF, Role.MANAGER];

/** Claims the pair in Redis. true = this process should send; Redis down = rely on the DB unique key. */
async function claim(key: string, ttlSeconds: number): Promise<boolean> {
  try {
    const ok = await redis.set(`${REDIS_PREFIX}${key}`, "1", "EX", ttlSeconds, "NX");
    return ok === "OK";
  } catch (err) {
    console.warn("[NextBookingAtRisk] Redis claim failed, falling back to the notification unique key:", err);
    return true;
  }
}

async function release(key: string): Promise<void> {
  try {
    await redis.del(`${REDIS_PREFIX}${key}`);
  } catch {
    /* the DB unique key still prevents duplicates */
  }
}

async function sendPair(pair: LoadedAtRiskPair, now: Date, dedupeKey: string): Promise<number> {
  const vehicle = pair.overdue.vehicles.find((v) => v.id === pair.vehicleId) ?? pair.overdue.vehicles[0];
  const message = atRiskMessage({
    regNo: vehicle?.regNo,
    vehicleName: vehicle ? `${vehicle.make} ${vehicle.model}` : null,
    overdueEndAt: pair.overdue.endAt,
    nextCustomerName: pair.next.customerName,
    nextStartAt: pair.next.startAt,
    now,
  });
  const recipients: NotificationRecipient[] = [{ branchId: pair.overdue.branchId, roles: STAFF_AND_MANAGER }];
  // The next booking may be at another branch (car moved between branches): tell them too.
  if (pair.next.branchId !== pair.overdue.branchId) {
    recipients.push({ branchId: pair.next.branchId, roles: STAFF_AND_MANAGER });
  }
  return notify({
    type: "RETURN_OVERDUE",
    recipients,
    branchId: pair.overdue.branchId,
    bookingId: pair.overdue.id,
    data: {
      bookingPublicId: pair.overdue.publicId,
      entity: "Booking",
      entityPublicId: pair.overdue.publicId,
    },
    dedupeKey,
    ...message,
  });
}

export async function runNextBookingAtRiskScan(
  now = new Date(),
): Promise<{ atRisk: number; notified: number; skipped: number; failed: number }> {
  const result = { atRisk: 0, notified: 0, skipped: 0, failed: 0 };
  if (running) return result;
  running = true;
  try {
    // A drop bill being settled means the car is back (overdue list: RETURN_IN_PROGRESS).
    const pairs = (await loadAtRiskPairs(now)).filter(
      (pair) => !isLiveReturnSession(pair.overdue.activePaymentSession, now),
    );
    result.atRisk = pairs.length;
    for (const pair of pairs) {
      const key = atRiskDedupeKey(pair);
      const repeatKey = `${key}:repeat`;
      const claimed: string[] = [];
      try {
        const first = await claim(key, AT_RISK_DEDUPE_TTL_SECONDS);
        if (first) claimed.push(key);
        // The first alert starts the 3 h wait; a repeat waits for it and for the day
        if (!first && !isRepeatHour(now)) {
          result.skipped++;
          continue;
        }
        if (await claim(repeatKey, AT_RISK_REPEAT_SECONDS)) claimed.push(repeatKey);
        else if (!first) {
          result.skipped++;
          continue;
        }
        const created = await sendPair(pair, now, first ? key : atRiskRepeatKey(key, now));
        if (created > 0) {
          result.notified++;
        } else {
          // Nothing written (no recipients yet, already in the DB, or a failure
          // notify() logged): drop the claim so a later tick can try again —
          // the DB unique key keeps that from duplicating.
          await Promise.all(claimed.map(release));
          result.skipped++;
        }
      } catch (err) {
        result.failed++;
        await Promise.all(claimed.map(release));
        console.error(`[NextBookingAtRisk] Failed for ${pair.overdue.publicId} → ${pair.next.publicId}:`, err);
      }
    }
    if (result.notified > 0 || result.failed > 0) {
      console.log(
        `[NextBookingAtRisk] ${result.atRisk} pair(s) at risk; alerted ${result.notified}, ${result.failed} failed.`,
      );
    }
  } catch (err) {
    console.error("[NextBookingAtRisk] Run failed:", err);
  } finally {
    running = false;
  }
  return result;
}

export function initNextBookingAtRiskWorker(): void {
  if (intervalHandle) return;
  if ((process.env.NEXT_BOOKING_AT_RISK_ALERTS ?? "").trim().toLowerCase() === "false") {
    console.log("[NextBookingAtRisk] Disabled (NEXT_BOOKING_AT_RISK_ALERTS=false)");
    return;
  }
  const minutes = Number(process.env.NEXT_BOOKING_AT_RISK_INTERVAL_MIN);
  const intervalMs = (Number.isFinite(minutes) && minutes >= 1 ? minutes : DEFAULT_INTERVAL_MIN) * 60_000;
  console.log(`[NextBookingAtRisk] Worker initialized — checked every ${intervalMs / 60_000} min`);
  void runNextBookingAtRiskScan();
  intervalHandle = setInterval(() => void runNextBookingAtRiskScan(), intervalMs);
}
