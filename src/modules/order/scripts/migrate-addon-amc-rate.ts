/**
 * One-time data fix for the client rule of 2026-12-09: an add-on (licence,
 * customization, additional service) without an AMC rate of its own uses the
 * AMC rate of its ORDER. The client never sent amc_percentage, so every add-on
 * saved so far has 0%.
 *
 * For every non-deleted add-on whose amc_rate.percentage is 0 or missing and
 * whose order exists and has an AMC rate above 0:
 *   1. amc_rate = { percentage: order rate, amount: cost x rate / 100 }
 *      (resolveAddonAmcRate, the same helper the API uses);
 *   2. the order's AMC `amount` grows by the difference (new amount - old);
 *   3. every payment of that AMC that is NOT billed yet (to_be_created,
 *      proforma, legacy pending) and whose from_date is on or after the
 *      add-on's start date (licence purchase_date, customization
 *      purchased_date, service date.start; else the order's purchased_date)
 *      grows by the same difference in amc_rate_amount. That is the rule
 *      getAmcReviewByOrderId applies to the payments it builds.
 * Invoice and paid payments are never touched. Idempotent: a migrated add-on
 * has a positive rate and is not selected again.
 *
 * Payments that already carry a licence / customization at the order rate are
 * left alone for that add-on: createAmcPaymentsTillYear prices a payment at
 * total_cost (base + customizations + licences) x order rate / 100, so adding
 * the add-on's amount again would count it twice. A payment counts as "already
 * priced" when its amc_rate_amount is within 1 rupee of
 * total_cost x amc_rate_applied / 100 AND its total_cost holds the add-on's
 * cost (total_cost >= order base cost + add-on cost); a payment made before the
 * add-on existed (total_cost = base only) still gets the amount. Additional
 * services are always added (that path leaves services out). Skipped payments
 * are counted per order and in total in the summary.
 *
 * The AMC document gets the same check: createAmcPaymentsTillYear also writes
 * amc.total_cost = base + customizations + licences and amc.amount = total_cost
 * x rate / 100. When amc.amount is within 1 rupee of total_cost x amc_percentage
 * / 100 (the order's rate when amc_percentage is missing) and total_cost holds
 * the add-on's cost, a licence / customization is already inside amc.amount and
 * its delta is not added; an AMC whose amount covers only the base gets it.
 * Additional services are always added. "AMC amount already priced (skipped)"
 * is counted per order and in total in the summary.
 *
 * Time zone: payments are compared with the add-on date by LOCAL day, exactly
 * as getAmcReviewByOrderId does. Run it with the same TZ as the API server
 * (e.g. TZ=Asia/Kolkata npm run migrate:addon-amc-rate); the summary prints
 * the time zone used. Run it right after the deploy, before users edit
 * add-ons (an edit re-prices that add-on by itself and the script then skips it).
 *
 * Usage (from server/):
 *   TZ=Asia/Kolkata npm run migrate:addon-amc-rate             # dry run: prints, writes nothing
 *   TZ=Asia/Kolkata npm run migrate:addon-amc-rate -- --apply  # writes
 *
 * Raw collection updates (no Mongoose middleware). Take a backup (mongodump)
 * before --apply: items are written first, then the AMC, so a crash in
 * between would leave that order's AMC short (re-running does not repair it).
 */
import mongoose, { Types, mongo } from 'mongoose';
import { isPositiveRate, resolveAddonAmcRate } from '../utils/addon-amc-rate';
import {
  customizationBaseAmount,
  licenseBaseAmount,
} from '../utils/standalone-payment-terms';

type AddonKey = 'licenses' | 'customizations' | 'additionalservices';

const TARGETS: {
  key: AddonKey;
  label: string;
  cost: (doc: any) => number;
  start: (doc: any) => unknown;
}[] = [
  {
    key: 'licenses',
    label: 'licences',
    cost: licenseBaseAmount,
    start: (doc) => doc.purchase_date,
  },
  {
    key: 'customizations',
    label: 'customizations',
    cost: customizationBaseAmount,
    start: (doc) => doc.purchased_date,
  },
  {
    key: 'additionalservices',
    label: 'additional services',
    cost: (doc) => doc?.cost || 0,
    start: (doc) => doc.date?.start,
  },
];

/** AMC payment statuses that are not billed yet ('pending' is the legacy name of 'to_be_created'). */
const UNBILLED = ['to_be_created', 'proforma', 'pending'];

export interface AddonAmcMigrationSummary {
  apply: boolean;
  /** Time zone of this process: payments are compared with the add-on date by LOCAL day. */
  timeZone: string;
  /** found = non-deleted add-ons without a rate; updated = given the order rate (would be, in a dry run). */
  items: Record<AddonKey, { found: number; updated: number }>;
  /** Add-ons left alone, and why. */
  skipped: {
    invalidOrderId: number;
    orderNotFound: number;
    orderWithoutAmcRate: number;
  };
  orders: {
    orderId: string;
    client: string;
    orderRate: number;
    items: number;
    hasAmc: boolean;
    /** Increase of the AMC `amount` of the order. */
    amcAmountIncrease: number;
    paymentsTouched: number;
    /**
     * Unbilled payments on or after an add-on date that were left alone for a licence /
     * customization because they are already priced at the order rate.
     */
    paymentsSkipped: number;
    /**
     * 1 when the AMC `amount` already carries the licences / customizations at the order
     * rate (createAmcPaymentsTillYear wrote it), so their deltas were not added; else 0.
     */
    amcAmountSkipped: number;
    /** Sum of what the touched (unbilled) payments grew by. */
    unbilledIncrease: number;
  }[];
  totalAmcAmountIncrease: number;
  totalPaymentsSkipped: number;
  /** Orders whose AMC `amount` was left alone for licences / customizations (already priced). */
  totalAmcAmountSkipped: number;
  /** Total increase of unbilled AMC (sum over the payments touched). */
  totalUnbilledIncrease: number;
}

/** The day of a date at local midnight, as getAmcReviewByOrderId compares it; null when it is no date. */
const dayOf = (value: unknown): Date | null => {
  if (!value) return null;
  const date = new Date(value as any);
  if (isNaN(date.getTime())) return null;
  date.setHours(0, 0, 0, 0);
  return date;
};

const OBJECT_ID = /^[0-9a-f]{24}$/i;
const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;
const isNum = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** Rupees of rounding noise allowed when deciding that a payment is priced at the order rate. */
const PRICED_TOLERANCE = 1;

/**
 * True when a payment already carries an add-on of this cost at the order rate,
 * as createAmcPaymentsTillYear writes it: amc_rate_amount = total_cost x
 * amc_rate_applied / 100 (within a rupee) and total_cost includes the add-on
 * (it is at least the order's base cost plus the add-on cost).
 */
const pricedAtOrderRate = (
  payment: any,
  baseCost: number,
  addonCost: number,
): boolean =>
  isNum(payment.total_cost) &&
  isNum(payment.amc_rate_applied) &&
  isNum(payment.amc_rate_amount) &&
  Math.abs(
    payment.amc_rate_amount -
      (payment.total_cost * payment.amc_rate_applied) / 100,
  ) <= PRICED_TOLERANCE &&
  payment.total_cost + PRICED_TOLERANCE >= baseCost + addonCost;

export async function migrateAddonAmcRate(
  db: mongo.Db,
  options: { apply: boolean },
): Promise<AddonAmcMigrationSummary> {
  const { apply } = options;
  const summary: AddonAmcMigrationSummary = {
    apply,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    items: {
      licenses: { found: 0, updated: 0 },
      customizations: { found: 0, updated: 0 },
      additionalservices: { found: 0, updated: 0 },
    },
    skipped: { invalidOrderId: 0, orderNotFound: 0, orderWithoutAmcRate: 0 },
    orders: [],
    totalAmcAmountIncrease: 0,
    totalPaymentsSkipped: 0,
    totalAmcAmountSkipped: 0,
    totalUnbilledIncrease: 0,
  };
  const notDeleted = { deleted: { $ne: true } };

  // 1. The add-ons that need a rate, grouped by order (order_id is a STRING on them)
  type Candidate = { key: AddonKey; doc: any; cost: number; start: unknown };
  const byOrder = new Map<string, Candidate[]>();
  for (const target of TARGETS) {
    const docs = await db
      .collection<any>(target.key)
      .find(notDeleted)
      .toArray();
    for (const doc of docs) {
      if (isPositiveRate(doc.amc_rate?.percentage)) continue;
      summary.items[target.key].found++;
      const orderId = String(doc.order_id ?? '');
      if (!OBJECT_ID.test(orderId)) {
        summary.skipped.invalidOrderId++;
        continue;
      }
      const list = byOrder.get(orderId) ?? [];
      list.push({
        key: target.key,
        doc,
        cost: target.cost(doc),
        start: target.start(doc),
      });
      byOrder.set(orderId, list);
    }
  }

  // 2. Their orders (a deleted order does not count as existing)
  const orders = await db
    .collection<any>('orders')
    .find({
      ...notDeleted,
      _id: { $in: [...byOrder.keys()].map((id) => new Types.ObjectId(id)) },
    })
    .toArray();
  const orderById = new Map(orders.map((order) => [String(order._id), order]));
  const clientNames = new Map<string, string>();
  const clientName = async (clientId: unknown): Promise<string> => {
    const id = String(clientId ?? '');
    if (!clientNames.has(id)) {
      const client = OBJECT_ID.test(id)
        ? await db
            .collection<any>('clients')
            .findOne({ _id: new Types.ObjectId(id) })
        : null;
      clientNames.set(id, client?.name ?? '(client ' + id + ')');
    }
    return clientNames.get(id);
  };

  // 3. Per order: the new rates, the AMC and its unbilled payments
  for (const [orderId, candidates] of byOrder) {
    const order = orderById.get(orderId);
    if (!order) {
      summary.skipped.orderNotFound += candidates.length;
      continue;
    }
    const orderRate = order.amc_rate?.percentage;
    if (!isPositiveRate(orderRate)) {
      summary.skipped.orderWithoutAmcRate += candidates.length;
      continue;
    }

    const changes = candidates.map((candidate) => {
      const next = resolveAddonAmcRate(undefined, candidate.cost, orderRate);
      return {
        ...candidate,
        next,
        delta: next.amount - num(candidate.doc.amc_rate?.amount),
        from: dayOf(candidate.start) ?? dayOf(order.purchased_date),
      };
    });

    const amc = await db
      .collection<any>('amcs')
      .findOne({ ...notDeleted, order_id: order._id });
    let amcAmountIncrease = 0;
    let amcAmountSkipped = 0;
    let paymentsTouched = 0;
    let paymentsSkipped = 0;
    let unbilledIncrease = 0;
    const baseCost = num(order.base_cost);
    const paymentSets: Record<string, number> = {};
    if (amc) {
      // The AMC document is priced at the order rate when createAmcPaymentsTillYear wrote it
      // (total_cost = base + customizations + licences, amount = total_cost x rate / 100):
      // it then already holds a licence / customization, so its delta is not added again.
      const amcRate = isPositiveRate(amc.amc_percentage)
        ? amc.amc_percentage
        : orderRate;
      for (const change of changes) {
        if (
          change.key !== 'additionalservices' &&
          pricedAtOrderRate(
            {
              total_cost: amc.total_cost,
              amc_rate_applied: amcRate,
              amc_rate_amount: amc.amount,
            },
            baseCost,
            change.cost,
          )
        ) {
          if (change.delta !== 0) amcAmountSkipped = 1;
          continue;
        }
        amcAmountIncrease += change.delta;
      }
      (Array.isArray(amc.payments) ? amc.payments : []).forEach(
        (payment: any, index: number) => {
          if (!UNBILLED.includes(payment?.status)) return;
          if (typeof payment.amc_rate_amount !== 'number') return;
          const paymentDay = dayOf(payment.from_date);
          if (!paymentDay) return;
          let growth = 0;
          let skipped = false;
          for (const change of changes) {
            if (!change.from || change.from > paymentDay) continue;
            // A licence / customization the payment already carries at the order rate: do not add it again
            if (
              change.key !== 'additionalservices' &&
              pricedAtOrderRate(payment, baseCost, change.cost)
            ) {
              if (change.delta !== 0) skipped = true;
              continue;
            }
            growth += change.delta;
          }
          if (skipped) paymentsSkipped++;
          if (growth === 0) return;
          paymentSets['payments.' + index + '.amc_rate_amount'] =
            payment.amc_rate_amount + growth;
          paymentsTouched++;
          unbilledIncrease += growth;
        },
      );
    }

    if (apply) {
      // Items first, each only while it still has no rate (safe to re-run)
      for (const change of changes) {
        await db.collection<any>(change.key).updateOne(
          {
            _id: change.doc._id,
            ...notDeleted,
            'amc_rate.percentage': { $not: { $gt: 0 } },
          },
          { $set: { amc_rate: change.next } },
        );
      }
      if (amc && (amcAmountIncrease !== 0 || paymentsTouched > 0)) {
        await db.collection<any>('amcs').updateOne(
          { _id: amc._id },
          {
            $set: {
              amount: num(amc.amount) + amcAmountIncrease,
              ...paymentSets,
            },
          },
        );
      }
    }

    for (const change of changes) summary.items[change.key].updated++;
    summary.totalAmcAmountIncrease += amcAmountIncrease;
    summary.totalPaymentsSkipped += paymentsSkipped;
    summary.totalAmcAmountSkipped += amcAmountSkipped;
    summary.totalUnbilledIncrease += unbilledIncrease;
    summary.orders.push({
      orderId,
      client: await clientName(order.client_id),
      orderRate,
      items: changes.length,
      hasAmc: !!amc,
      amcAmountIncrease,
      paymentsTouched,
      paymentsSkipped,
      amcAmountSkipped,
      unbilledIncrease,
    });
  }

  return summary;
}

const money = (value: number): string =>
  value.toLocaleString('en-US', { maximumFractionDigits: 2 });

/** The summary as printable lines. */
export function formatAddonAmcMigrationSummary(
  summary: AddonAmcMigrationSummary,
): string[] {
  const verb = summary.apply ? 'updated' : 'would update';
  const lines: string[] = [];
  lines.push(
    `  time zone: ${summary.timeZone} (payments are compared by local day: it must be the API server's, e.g. TZ=Asia/Kolkata)`,
  );
  for (const target of TARGETS) {
    const { found, updated } = summary.items[target.key];
    lines.push(
      `  ${target.label}: ${found} without an AMC rate, ${verb} ${updated}`,
    );
  }
  const { invalidOrderId, orderNotFound, orderWithoutAmcRate } = summary.skipped;
  lines.push(
    `  skipped: ${orderNotFound} (order not found), ${invalidOrderId} (order_id is not an id), ${orderWithoutAmcRate} (order has no AMC rate)`,
  );
  lines.push('  per order:');
  for (const order of summary.orders) {
    lines.push(
      `    ${order.client} (order ${order.orderId}, rate ${order.orderRate}%): add-ons ${order.items}, AMC amount +${money(order.amcAmountIncrease)}, ${order.paymentsTouched} payments ${summary.apply ? 'touched' : 'to touch'} (+${money(order.unbilledIncrease)}), ${order.paymentsSkipped} already priced at the order rate (skipped), ${order.amcAmountSkipped} AMC amount already priced (skipped)${order.hasAmc ? '' : ' [no AMC]'}`,
    );
  }
  if (summary.orders.length === 0) lines.push('    (none)');
  lines.push(
    `  total increase of AMC amount: ${money(summary.totalAmcAmountIncrease)}`,
  );
  lines.push(
    `  total increase of unbilled AMC: ${money(summary.totalUnbilledIncrease)}`,
  );
  lines.push(
    `  payments skipped (licence / customization already priced at the order rate): ${summary.totalPaymentsSkipped}`,
  );
  lines.push(
    `  AMC amounts skipped (licence / customization already priced at the order rate): ${summary.totalAmcAmountSkipped}`,
  );
  return lines;
}

function loadEnv() {
  if (process.env.DATABASE_URL) return;
  const loadEnvFile = (process as any).loadEnvFile;
  if (typeof loadEnvFile === 'function') {
    try {
      loadEnvFile('.env');
    } catch {
      // fall through to the DATABASE_URL check below
    }
  }
}

async function run() {
  const apply = process.argv.includes('--apply');
  loadEnv();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');

  const conn = await mongoose.createConnection(url).asPromise();
  try {
    console.log(
      `${apply ? '' : '[DRY RUN] '}Giving add-ons without an AMC rate their order's rate on db "${conn.db.databaseName}"`,
    );
    const summary = await migrateAddonAmcRate(conn.db, { apply });
    formatAddonAmcMigrationSummary(summary).forEach((line) => console.log(line));
    console.log(
      apply
        ? 'Done.'
        : 'Dry run complete, nothing written. Re-run with --apply to write.',
    );
  } finally {
    await conn.close();
  }
}

// Importing this file (tests) must not connect to anything.
if (require.main === module) {
  run().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
