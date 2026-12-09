import { Types } from 'mongoose';
import type { HarnessModels } from './harness';
import { ist, istIso } from './dates';

// Loose on purpose: fixtures build documents the way production holds them, and
// a few of those shapes (client_id as a string, legacy statuses) are not what
// the TypeScript classes describe.
type Doc = any;

/**
 * Builders with production-like defaults. Everything goes through the REAL
 * Mongoose models, so casting works exactly as in the app:
 *  - Order.client_id is a Mixed path: it is stored as the STRING we pass.
 *  - AMC.client_id / AMC.order_id are ObjectId paths.
 *  - Order.payment_terms is an array of Mixed: invoice_date stays an ISO STRING
 *    and a legacy status such as 'pending' is stored as written.
 *  - Licence / customization / additional-service order_id is Mixed: a STRING.
 */
export const makeFixtures = (m: HarnessModels) => {
  let seq = 0;
  const next = () => ++seq;

  const product = (over: Doc = {}) =>
    m.product.create({
      name: 'Product ' + next(),
      short_name: 'P' + seq,
      description: 'Test product',
      ...over,
    });

  const client = (over: Doc = {}) =>
    m.client.create({
      name: 'Client ' + next(),
      amc_frequency_in_months: 12,
      is_parent_company: false,
      ...over,
    });

  /** An order of `owner`, listed on the client like the app does. */
  const order = async (owner: Doc, over: Doc = {}) => {
    const products = over.products ?? [(await product())._id];
    const doc = await m.order.create({
      client_id: String(owner._id),
      base_cost: 1_000_000,
      amc_rate: { percentage: 20, amount: 200_000 },
      status: 'active',
      purchased_date: ist('2026-04-10'),
      amc_start_date: ist('2025-04-01'),
      payment_terms: [],
      agreements: [],
      other_documents: [],
      ...over,
      products,
    });
    await m.client.updateOne(
      { _id: owner._id },
      { $push: { orders: doc._id } },
    );
    return doc;
  };

  /** The AMC of `ord` (client_id / order_id are real ObjectIds), linked both ways. */
  const amc = async (
    owner: Doc,
    ord: Doc,
    payments: Doc[] = [],
    over: Doc = {},
  ) => {
    const doc = await m.amc.create({
      order_id: ord._id,
      client_id: owner._id,
      total_cost: ord.base_cost,
      amount: ord.amc_rate.amount,
      amc_percentage: ord.amc_rate.percentage,
      products: ord.products,
      start_date: ord.amc_start_date,
      payments,
      ...over,
    });
    await m.order.updateOne({ _id: ord._id }, { $set: { amc_id: doc._id } });
    await m.client.updateOne({ _id: owner._id }, { $push: { amcs: doc._id } });
    return doc;
  };

  /** Order payment term as stored in production: invoice_date is an ISO string. */
  const orderTerm = (
    name: string,
    amount: number,
    status: string,
    invoiceDay?: string,
    over: Doc = {},
  ) => ({
    name,
    percentage_from_base_cost: 0,
    calculated_amount: amount,
    status,
    ...(invoiceDay
      ? { invoice_date: istIso(invoiceDay), invoice_number: 'INV-' + next() }
      : {}),
    ...over,
  });

  /** Licence / customization payment term: invoice_date is a real Date. */
  const itemTerm = (
    name: string,
    amount: number,
    status: string,
    invoiceDay?: string,
    over: Doc = {},
  ) => ({
    name,
    percentage_from_base_cost: 0,
    calculated_amount: amount,
    status,
    invoice_date: invoiceDay ? ist(invoiceDay) : null,
    ...over,
  });

  /** One AMC payment period; add invoice_date / received_date through `over` (as Dates). */
  const amcPayment = (
    from: string,
    to: string,
    status: string,
    amount: number,
    over: Doc = {},
  ) => ({
    from_date: ist(from),
    to_date: ist(to),
    status,
    amc_rate_applied: 20,
    amc_rate_amount: amount,
    total_cost: 1_000_000,
    ...over,
  });

  const customization = (ord: Doc, over: Doc = {}) =>
    m.customization.create({
      product_id: ord.products[0],
      order_id: String(ord._id),
      cost: 100_000,
      title: 'Custom report',
      type: 'customization',
      modules: [],
      purchased_date: ist('2026-08-01'),
      payment_status: 'to_be_created',
      payment_terms: [],
      amc_rate: { percentage: 0, amount: 0 },
      ...over,
    });

  const license = (ord: Doc, over: Doc = {}) =>
    m.license.create({
      product_id: ord.products[0],
      order_id: String(ord._id),
      rate: { amount: 10_000, percentage: 0 },
      total_license: 5,
      purchase_date: ist('2026-05-01'),
      payment_status: 'to_be_created',
      payment_terms: [],
      amc_rate: { percentage: 0, amount: 0 },
      ...over,
    });

  const additionalService = (ord: Doc, over: Doc = {}) =>
    m.additionalService.create({
      product_id: ord.products[0],
      order_id: String(ord._id),
      name: 'On-site training',
      date: { start: ist('2026-11-01'), end: ist('2026-11-05') },
      cost: 30_000,
      payment_status: 'to_be_created',
      purchased_date: ist('2026-11-01'),
      amc_rate: { percentage: 0, amount: 0 },
      ...over,
    });

  /** A string id as the ObjectId the raw collection stores in _id. */
  const toObjectId = (id: unknown) =>
    typeof id === 'string' ? new Types.ObjectId(id) : id;

  /** The stored document, bypassing Mongoose (no casting, soft-deleted rows included). */
  const raw = (model: { collection: any }, id: unknown) =>
    model.collection.findOne({ _id: toObjectId(id) });

  /** The payments of an AMC as stored (raw read: no Mongoose casting, nothing populated). */
  const storedPayments = async (ownerAmc: Doc): Promise<any[]> =>
    (await raw(m.amc, ownerAmc._id)).payments;

  /**
   * Lists add-ons on an order the way the app does: Order.customizations /
   * licenses / additional_services hold their ids. Only the lists you pass
   * are written.
   */
  const attachAddOns = async (
    ord: Doc,
    addOns: {
      customizations?: Doc[];
      licenses?: Doc[];
      additional_services?: Doc[];
    },
  ): Promise<void> => {
    const lists: Record<string, unknown[]> = {};
    for (const [key, docs] of Object.entries(addOns)) {
      if (docs) lists[key] = docs.map((doc) => doc._id);
    }
    await m.order.updateOne({ _id: ord._id }, { $set: lists });
  };

  /**
   * Soft delete exactly as mongoose-delete stores it. Throws when no document
   * has that id, so a typo cannot leave a test passing against an untouched row.
   */
  const softDelete = async (model: { collection: any }, id: unknown) => {
    const result = await model.collection.updateOne(
      { _id: toObjectId(id) },
      { $set: { deleted: true, deletedAt: new Date() } },
    );
    if (result.matchedCount === 0) {
      throw new Error(
        `softDelete: no document with _id ${String(id)} in ${model.collection.collectionName}`,
      );
    }
    return result;
  };

  return {
    product,
    client,
    order,
    amc,
    orderTerm,
    itemTerm,
    amcPayment,
    customization,
    license,
    additionalService,
    raw,
    storedPayments,
    attachAddOns,
    softDelete,
  };
};

export type Fixtures = ReturnType<typeof makeFixtures>;
