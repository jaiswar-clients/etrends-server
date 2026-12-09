/**
 * AMC rate of an add-on (licence, customization, additional service).
 *
 * Client rule 2026-12-09: an add-on that has no AMC rate of its own (the
 * percentage is missing, null, 0 or not a positive number) uses the AMC rate of
 * its ORDER (order.amc_rate.percentage). A positive percentage is used as
 * given. The amount is cost x percentage / 100, not rounded.
 *
 * The order's AMC charge per period is the order's base AMC plus the
 * amc_rate.amount of each add-on, so this is the single place that decides
 * what an add-on adds to it.
 */
export interface AddonAmcRate {
  percentage: number;
  amount: number;
}

/** A finite number above 0. */
export const isPositiveRate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

export function resolveAddonAmcRate(
  requestedPct: unknown,
  cost: unknown,
  orderPct: unknown,
): AddonAmcRate {
  const percentage = isPositiveRate(requestedPct)
    ? requestedPct
    : isPositiveRate(orderPct)
      ? orderPct
      : 0;
  const base = typeof cost === 'number' && Number.isFinite(cost) ? cost : 0;
  return { percentage, amount: (base * percentage) / 100 };
}
