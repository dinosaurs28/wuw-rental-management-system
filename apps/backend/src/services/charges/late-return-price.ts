/**
 * What whole hours of a late return cost (pure: no database). Client, Dec 2026:
 * "12 hours late is the 12-hour package, not 12 × the hourly rate".
 *
 *   under 12 h   hours × the per-hour rate, never above the 12-hour price
 *   12 h         the vehicle's 12-hour package price
 *   12 – 24 h    the 12-hour price + the hours after it × the per-hour rate,
 *                never above the 24-hour price
 *   24 h or more each full day at the 24-hour price + the rest as above
 *
 * The caps keep a longer delay from costing less than a shorter one (₹100/hr
 * with a ₹300 12-hour price: 11 h would be ₹1,100, 12 h ₹300). Prices are the
 * vehicle's weekday, GST-inclusive package totals; a price that isn't set is
 * skipped (with neither, plain hours × rate as before). A ₹0 hourly rate means
 * no late charge at all.
 */
import Decimal from "decimal.js";

export interface LatePriceCard {
  extraHourRate: Decimal;
  /** 12-hour / 24-hour package price; null = not set */
  price12Hour?: Decimal | null;
  price24Hour?: Decimal | null;
}

const money = (d: Decimal) => `₹${d.toFixed(2)}`;
const positive = (d: Decimal | null | undefined) => (d && d.gt(0) ? d : null);

/** `hours` whole hours late → the charge and how it was worked out ("12 hours ₹300.00 + 2 hr × ₹100.00/hr"). */
export function priceLateHours(hours: number, card: LatePriceCard): { amount: Decimal; breakdown: string } {
  const rate = card.extraHourRate;
  const p12 = positive(card.price12Hour);
  const p24 = positive(card.price24Hour);
  const hourly = (h: number) => `${h} hr × ${money(rate)}/hr`;
  if (hours <= 0 || !rate.gt(0) || (!p12 && !p24)) {
    return { amount: rate.mul(Math.max(0, hours)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP), breakdown: hourly(Math.max(0, hours)) };
  }

  /** Up to 24 hours */
  const block = (h: number): { amount: Decimal; breakdown: string } => {
    let part: { amount: Decimal; breakdown: string };
    if (p12 && h >= 12) {
      const extra = h - 12;
      part = {
        amount: p12.plus(rate.mul(extra)),
        breakdown: `12 hours ${money(p12)}${extra > 0 ? ` + ${hourly(extra)}` : ""}`,
      };
    } else {
      part = { amount: rate.mul(h), breakdown: hourly(h) };
      if (p12 && part.amount.gt(p12)) part = { amount: p12, breakdown: `${h} hr at the 12-hour price ${money(p12)}` };
    }
    if (p24 && part.amount.gt(p24)) part = { amount: p24, breakdown: `${h} hr at the 24-hour price ${money(p24)}` };
    return part;
  };

  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  let amount = new Decimal(0);
  const parts: string[] = [];
  if (days > 0) {
    const day = p24 ?? block(24).amount;
    amount = amount.plus(day.mul(days));
    parts.push(`${days} ${days === 1 ? "day" : "days"} × ${money(day)}`);
  }
  if (rest > 0) {
    const part = block(rest);
    amount = amount.plus(part.amount);
    parts.push(part.breakdown);
  }
  return { amount: amount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP), breakdown: parts.join(" + ") };
}

/** The package prices of a pricing row (vehicle or branch defaults): the GST-inclusive totals. */
export function latePackagePrices(row: {
  totalRent12Hour?: unknown;
  totalRent24Hour?: unknown;
  price12Hour?: unknown;
  price24Hour?: unknown;
}): { price12Hour: Decimal | null; price24Hour: Decimal | null } {
  const read = (total: unknown, price: unknown) => {
    const v = total ?? price;
    return v == null ? null : positive(new Decimal(String(v)));
  };
  return { price12Hour: read(row.totalRent12Hour, row.price12Hour), price24Hour: read(row.totalRent24Hour, row.price24Hour) };
}

export const LATE_PRICING_SELECT = {
  extraHourRate: true,
  totalRent12Hour: true,
  totalRent24Hour: true,
  price12Hour: true,
  price24Hour: true,
} as const;
