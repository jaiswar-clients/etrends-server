import { useHarness } from '@test/support/harness';
import { ist } from '@test/support/dates';
import {
  formatAddonAmcMigrationSummary,
  migrateAddonAmcRate,
} from './migrate-addon-amc-rate';

// One-time data fix for the client rule of 2026-12-09: add-ons saved with an AMC
// rate of 0% (every one in the database) take the AMC rate of their order, and
// the AMC of the order, plus its payments that are not billed yet, grow with them.
describe('migrate:addon-amc-rate (migrateAddonAmcRate)', () => {
  const h = useHarness();
  const db = () => h.models.order.db.db;

  const amcDoc = (amc: any) => h.fx.raw(h.models.amc, amc._id);
  const amounts = async (amc: any) =>
    (await h.fx.storedPayments(amc)).map((p: any) => p.amc_rate_amount);
  const rateOf = async (model: any, item: any) =>
    (await h.fx.raw(model, item._id)).amc_rate;

  /**
   * One order at 20% with an AMC holding 7 payments (each 200,000, no add-on
   * share yet) and one 0% add-on of each type:
   *   licence        50,000 from 2026-05-01  -> 10,000
   *   customization 100,000 from 2026-08-01  -> 20,000
   *   service        30,000 from 2026-11-01  ->  6,000
   *   customization  10,000 from 2026-12-01, amc_rate missing -> 2,000
   */
  const seed = async () => {
    const product = await h.fx.product();
    const client = await h.fx.client({ name: 'Suzlon' });
    const order = await h.fx.order(client, { products: [product._id] });
    const amc = await h.fx.amc(
      client,
      order,
      [
        h.fx.amcPayment('2026-04-01', '2026-07-01', 'paid', 200_000),
        h.fx.amcPayment('2026-05-01', '2026-08-01', 'to_be_created', 200_000), // on the licence date
        h.fx.amcPayment('2026-09-01', '2026-10-01', 'invoice', 200_000),
        h.fx.amcPayment('2026-10-01', '2027-01-01', 'proforma', 200_000),
        h.fx.amcPayment('2027-01-01', '2027-04-01', 'to_be_created', 200_000),
        h.fx.amcPayment('2027-04-01', '2027-07-01', 'paid', 200_000),
        h.fx.amcPayment('2027-07-01', '2027-10-01', 'to_be_created', 200_000),
      ],
      { total_cost: 1_190_000, amount: 200_000 },
    );
    // a legacy 'pending' payment (before 'to_be_created' replaced it): not allowed by the schema enum, stored raw
    await h.models.amc.collection.updateOne(
      { _id: amc._id },
      { $set: { 'payments.6.status': 'pending' } },
    );
    const licence = await h.fx.license(order); // 5 x 10,000, purchase_date 2026-05-01
    const customization = await h.fx.customization(order, { cost: 100_000 }); // purchased 2026-08-01
    const service = await h.fx.additionalService(order, { cost: 30_000 }); // starts 2026-11-01
    const noRate = await h.fx.customization(order, {
      cost: 10_000,
      purchased_date: ist('2026-12-01'),
    });
    await h.models.customization.collection.updateOne(
      { _id: noRate._id },
      { $unset: { amc_rate: '' } },
    );
    return { client, order, amc, licence, customization, service, noRate };
  };

  const everything = async () => ({
    amcs: await h.models.amc.collection.find({}).toArray(),
    licenses: await h.models.license.collection.find({}).toArray(),
    customizations: await h.models.customization.collection.find({}).toArray(),
    services: await h.models.additionalService.collection.find({}).toArray(),
  });

  it('add-ons at 0% or without a rate get the ORDER rate (20%) of their order, from the cost of each type', async () => {
    const { licence, customization, service, noRate } = await seed();

    const summary = await migrateAddonAmcRate(db(), { apply: true });

    expect(await rateOf(h.models.license, licence)).toMatchObject({
      percentage: 20,
      amount: 10_000,
    });
    expect(await rateOf(h.models.customization, customization)).toMatchObject({
      percentage: 20,
      amount: 20_000,
    });
    expect(await rateOf(h.models.additionalService, service)).toMatchObject({
      percentage: 20,
      amount: 6_000,
    });
    expect(await rateOf(h.models.customization, noRate)).toMatchObject({
      percentage: 20,
      amount: 2_000,
    });
    expect(summary.items).toMatchObject({
      licenses: { updated: 1 },
      customizations: { updated: 2 },
      additionalservices: { updated: 1 },
    });
  });

  it('add-ons that have their own positive rate, soft-deleted add-ons and add-ons of an order without an AMC rate stay as they are', async () => {
    const product = await h.fx.product();
    const client = await h.fx.client();
    const order = await h.fx.order(client, { products: [product._id] });
    await h.fx.amc(client, order);
    const own = await h.fx.license(order, {
      amc_rate: { percentage: 10, amount: 5_000 },
    });
    const deleted = await h.fx.license(order);
    await h.fx.softDelete(h.models.license, deleted._id);
    const noOrderRate = await h.fx.order(client, {
      products: [product._id],
      amc_rate: { percentage: 0, amount: 0 },
    });
    const zeroRateOrderItem = await h.fx.license(noOrderRate);

    const summary = await migrateAddonAmcRate(db(), { apply: true });

    expect(await rateOf(h.models.license, own)).toMatchObject({
      percentage: 10,
      amount: 5_000,
    });
    expect(await rateOf(h.models.license, deleted)).toMatchObject({
      percentage: 0,
      amount: 0,
    });
    expect(await rateOf(h.models.license, zeroRateOrderItem)).toMatchObject({
      percentage: 0,
      amount: 0,
    });
    expect(summary.items.licenses.updated).toBe(0);
    expect(summary.skipped.orderWithoutAmcRate).toBe(1);
  });

  it('add-ons whose order does not exist (or whose order_id is not an id) are skipped and reported, not guessed', async () => {
    const product = await h.fx.product();
    const client = await h.fx.client();
    const order = await h.fx.order(client, { products: [product._id] });
    const orphan = await h.fx.license(order, {
      order_id: '64b64b64b64b64b64b64b64b', // no such order
    });
    const garbage = await h.fx.license(order, { order_id: 'not-an-id' });

    const summary = await migrateAddonAmcRate(db(), { apply: true });

    expect(await rateOf(h.models.license, orphan)).toMatchObject({
      percentage: 0,
      amount: 0,
    });
    expect(await rateOf(h.models.license, garbage)).toMatchObject({
      percentage: 0,
      amount: 0,
    });
    expect(summary.items.licenses.updated).toBe(0);
    expect(summary.skipped).toMatchObject({
      orderNotFound: 1,
      invalidOrderId: 1,
    });
  });

  it('the AMC of the order grows by the sum of the add-on amounts; its total cost is not touched', async () => {
    const { amc } = await seed();

    await migrateAddonAmcRate(db(), { apply: true });

    const stored = await amcDoc(amc);
    expect(stored.amount).toBe(238_000); // 200,000 + 10,000 + 20,000 + 6,000 + 2,000
    expect(stored.total_cost).toBe(1_190_000);
  });

  it('unbilled payments (to_be_created, proforma, legacy pending) on or after the item date grow by its amount; invoice and paid payments never change', async () => {
    const { amc } = await seed();

    const summary = await migrateAddonAmcRate(db(), { apply: true });

    expect(await amounts(amc)).toEqual([
      200_000, // paid, before every item
      210_000, // to_be_created on 2026-05-01 = the licence date: + licence 10,000
      200_000, // invoice 2026-09-01, after the licence and the customization: billed, unchanged
      230_000, // proforma 2026-10-01: + licence 10,000 + customization 20,000
      238_000, // to_be_created 2027-01-01: + all four items (38,000)
      200_000, // paid 2027-04-01: billed, unchanged
      238_000, // legacy pending 2027-07-01: + all four items
    ]);
    const payments = await h.fx.storedPayments(amc);
    expect(payments.map((p: any) => p.status)).toEqual([
      'paid',
      'to_be_created',
      'invoice',
      'proforma',
      'to_be_created',
      'paid',
      'pending',
    ]);
    expect(payments.map((p: any) => p.total_cost)).toEqual(
      Array(7).fill(1_000_000), // the cost was already in the payments: only the amount moves
    );
    expect(summary.totalUnbilledIncrease).toBe(10_000 + 30_000 + 38_000 + 38_000);
  });

  it('an add-on without a date counts from the order purchase date', async () => {
    const product = await h.fx.product();
    const client = await h.fx.client();
    const order = await h.fx.order(client, {
      products: [product._id],
      purchased_date: ist('2026-06-15'),
    });
    const amc = await h.fx.amc(client, order, [
      h.fx.amcPayment('2026-04-01', '2026-07-01', 'to_be_created', 200_000), // before the order purchase
      h.fx.amcPayment('2026-07-01', '2026-10-01', 'to_be_created', 200_000),
    ]);
    const licence = await h.fx.license(order, { purchase_date: null });

    await migrateAddonAmcRate(db(), { apply: true });

    expect(await rateOf(h.models.license, licence)).toMatchObject({
      percentage: 20,
      amount: 10_000,
    });
    expect(await amounts(amc)).toEqual([200_000, 210_000]);
  });

  it('an order without an AMC still gets its add-on rates set, and is reported as having no AMC', async () => {
    const product = await h.fx.product();
    const client = await h.fx.client({ name: 'No AMC Ltd' });
    const order = await h.fx.order(client, { products: [product._id] });
    const licence = await h.fx.license(order);

    const summary = await migrateAddonAmcRate(db(), { apply: true });

    expect(await rateOf(h.models.license, licence)).toMatchObject({
      percentage: 20,
      amount: 10_000,
    });
    expect(summary.orders).toEqual([
      expect.objectContaining({
        client: 'No AMC Ltd',
        hasAmc: false,
        paymentsTouched: 0,
        amcAmountIncrease: 0,
      }),
    ]);
  });

  it('a dry run (no apply) reports the same numbers and writes nothing', async () => {
    await seed();
    const before = await everything();

    const dry = await migrateAddonAmcRate(db(), { apply: false });

    expect(await everything()).toEqual(before);
    expect(dry.apply).toBe(false);
    expect(dry.totalUnbilledIncrease).toBe(116_000);
    expect(dry.totalAmcAmountIncrease).toBe(38_000);

    const applied = await migrateAddonAmcRate(db(), { apply: true });
    expect(applied.totalUnbilledIncrease).toBe(dry.totalUnbilledIncrease);
    expect(applied.orders).toEqual(dry.orders);
  });

  it('is idempotent: a second run finds nothing to do and changes nothing', async () => {
    await seed();
    await migrateAddonAmcRate(db(), { apply: true });
    const afterFirst = await everything();

    const second = await migrateAddonAmcRate(db(), { apply: true });

    expect(await everything()).toEqual(afterFirst);
    expect(second.items.licenses.updated).toBe(0);
    expect(second.items.customizations.updated).toBe(0);
    expect(second.items.additionalservices.updated).toBe(0);
    expect(second.orders).toEqual([]);
    expect(second.totalUnbilledIncrease).toBe(0);
  });

  it('the summary names the client, the AMC increase and the payments touched per order, and the total increase of unbilled AMC', async () => {
    await seed();

    const summary = await migrateAddonAmcRate(db(), { apply: true });

    expect(summary.orders).toEqual([
      expect.objectContaining({
        client: 'Suzlon',
        orderRate: 20,
        items: 4,
        hasAmc: true,
        amcAmountIncrease: 38_000,
        paymentsTouched: 4,
        unbilledIncrease: 116_000,
      }),
    ]);
    const text = formatAddonAmcMigrationSummary(summary).join('\n');
    expect(text).toContain('Suzlon');
    expect(text).toContain('4 payments');
    expect(text).toContain('total increase of unbilled AMC: 116,000');
  });

  it('the summary header names the time zone of the process: payments are compared by local day, so it must match the API server', async () => {
    await seed();

    const summary = await migrateAddonAmcRate(db(), { apply: false });

    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(summary.timeZone).toBe(zone);
    expect(formatAddonAmcMigrationSummary(summary)[0]).toContain(
      'time zone: ' + zone,
    );
  });

  // createAmcPaymentsTillYear prices a payment at total_cost x order rate, with
  // total_cost = base + customizations + licences (additional services are left
  // out). Adding the add-on's amount on top would count licences and
  // customizations twice.
  describe('payments already priced at the order rate (createAmcPaymentsTillYear output)', () => {
    // Order 1,000,000 at 20%; add-ons at 0%: licence 50,000 (from 2026-05-01)
    // -> 10,000, customization 100,000 (2026-08-01) -> 20,000, service 30,000
    // (2026-11-01) -> 6,000.
    const seedPriced = async (payments: any[]) => {
      const product = await h.fx.product();
      const client = await h.fx.client({ name: 'Priced Ltd' });
      const order = await h.fx.order(client, { products: [product._id] });
      const amc = await h.fx.amc(client, order, payments, {
        total_cost: 1_150_000,
        amount: 230_000,
      });
      await h.fx.license(order);
      await h.fx.customization(order, { cost: 100_000 });
      await h.fx.additionalService(order, { cost: 30_000 });
      return { amc };
    };
    // total_cost 1,150,000 = base + licence + customization; amount = 20% of it
    const tillYear = (from: string, to: string) =>
      h.fx.amcPayment(from, to, 'to_be_created', 230_000, {
        total_cost: 1_150_000,
      });

    it('is not changed for a licence or a customization, but gets the additional-service delta (that path leaves services out)', async () => {
      const { amc } = await seedPriced([
        tillYear('2027-01-01', '2027-04-01'),
        tillYear('2027-04-01', '2027-07-01'),
      ]);

      const summary = await migrateAddonAmcRate(db(), { apply: true });

      expect(await amounts(amc)).toEqual([236_000, 236_000]); // 230,000 + service 6,000, not + 36,000
      expect(summary.orders[0]).toMatchObject({
        paymentsTouched: 2,
        paymentsSkipped: 2,
        unbilledIncrease: 12_000,
      });
      expect(summary.totalPaymentsSkipped).toBe(2);
      expect(summary.totalUnbilledIncrease).toBe(12_000);
    });

    it('a Review-shaped payment (amount = base only while total_cost includes the add-on cost) still gets every delta', async () => {
      const { amc } = await seedPriced([
        h.fx.amcPayment('2027-01-01', '2027-04-01', 'to_be_created', 200_000, {
          total_cost: 1_150_000,
        }),
      ]);

      const summary = await migrateAddonAmcRate(db(), { apply: true });

      expect(await amounts(amc)).toEqual([236_000]); // 200,000 + 10,000 + 20,000 + 6,000
      expect(summary.orders[0]).toMatchObject({
        paymentsTouched: 1,
        paymentsSkipped: 0,
        unbilledIncrease: 36_000,
      });
      expect(summary.totalPaymentsSkipped).toBe(0);
    });

    it('a payment whose total_cost is the base only (made before the add-ons existed) still gets the delta, even though amount = total x rate', async () => {
      const { amc } = await seedPriced([
        h.fx.amcPayment('2027-01-01', '2027-04-01', 'to_be_created', 200_000), // total_cost 1,000,000
      ]);

      const summary = await migrateAddonAmcRate(db(), { apply: true });

      expect(await amounts(amc)).toEqual([236_000]);
      expect(summary.orders[0]).toMatchObject({ paymentsSkipped: 0 });
    });

    it('"priced" means within 1 rupee of total_cost x applied rate / 100', async () => {
      const { amc } = await seedPriced([
        h.fx.amcPayment(
          '2027-01-01',
          '2027-04-01',
          'to_be_created',
          230_000.9,
          { total_cost: 1_150_000 },
        ), // 0.90 off: priced
        h.fx.amcPayment('2027-04-01', '2027-07-01', 'to_be_created', 229_998, {
          total_cost: 1_150_000,
        }), // 2 off: not priced
      ]);

      await migrateAddonAmcRate(db(), { apply: true });

      expect(await amounts(amc)).toEqual([236_000.9, 265_998]);
    });

    it('billed payments are never touched and never counted as skipped; the summary counts skipped payments per order and in total, dry run and apply alike', async () => {
      const { amc } = await seedPriced([
        h.fx.amcPayment('2026-10-01', '2027-01-01', 'invoice', 230_000, {
          total_cost: 1_150_000,
        }),
        tillYear('2027-01-01', '2027-04-01'),
        h.fx.amcPayment('2027-04-01', '2027-07-01', 'proforma', 200_000, {
          total_cost: 1_150_000,
        }), // Review-shaped
      ]);

      const dry = await migrateAddonAmcRate(db(), { apply: false });
      const applied = await migrateAddonAmcRate(db(), { apply: true });

      expect(applied.orders).toEqual(dry.orders);
      expect(applied.totalPaymentsSkipped).toBe(1);
      expect(applied.orders[0]).toMatchObject({
        paymentsTouched: 2,
        paymentsSkipped: 1,
      });
      expect(await amounts(amc)).toEqual([230_000, 236_000, 236_000]);
      const text = formatAddonAmcMigrationSummary(applied).join('\n');
      expect(text).toContain('1 already priced at the order rate');
      expect(text).toContain('payments skipped');
    });
  });

  // createAmcPaymentsTillYear also writes amc.total_cost = base + customizations
  // + licences and amc.amount = total_cost x rate / 100. For an AMC last written
  // by that path the licence / customization share is already inside amc.amount,
  // so adding the delta again would count it twice.
  describe('AMC amount already priced at the order rate (createAmcPaymentsTillYear output)', () => {
    // Order 1,000,000 at 20%; add-ons at 0%: licence 50,000 -> 10,000,
    // customization 100,000 -> 20,000, service 30,000 -> 6,000.
    const seedAmc = async (
      amcOver: any,
      addons: { licence?: boolean; customization?: boolean; service?: boolean },
      payments: any[] = [],
    ) => {
      const product = await h.fx.product();
      const client = await h.fx.client({ name: 'Priced AMC Ltd' });
      const order = await h.fx.order(client, { products: [product._id] });
      const amc = await h.fx.amc(client, order, payments, amcOver);
      if (addons.licence) await h.fx.license(order);
      if (addons.customization) {
        await h.fx.customization(order, { cost: 100_000 });
      }
      if (addons.service) await h.fx.additionalService(order, { cost: 30_000 });
      return { amc };
    };
    const all = { licence: true, customization: true, service: true };
    // total_cost 1,150,000 = base + licence + customization; amount = 20% of it
    const tillYearAmc = {
      total_cost: 1_150_000,
      amount: 230_000,
      amc_percentage: 20,
    };

    it('keeps its amount for a licence and a customization, but gets the additional-service delta (that path leaves services out)', async () => {
      const { amc } = await seedAmc(tillYearAmc, all);

      const summary = await migrateAddonAmcRate(db(), { apply: true });

      const stored = await amcDoc(amc);
      expect(stored.amount).toBe(236_000); // 230,000 + service 6,000, not + 36,000
      expect(stored.total_cost).toBe(1_150_000);
      expect(summary.orders[0]).toMatchObject({
        amcAmountIncrease: 6_000,
        amcAmountSkipped: 1,
      });
      expect(summary.totalAmcAmountIncrease).toBe(6_000);
      expect(summary.totalAmcAmountSkipped).toBe(1);
    });

    it('a licence alone leaves the amount exactly as it is', async () => {
      const { amc } = await seedAmc(tillYearAmc, { licence: true });

      const summary = await migrateAddonAmcRate(db(), { apply: true });

      expect((await amcDoc(amc)).amount).toBe(230_000);
      expect(summary.orders[0]).toMatchObject({
        amcAmountIncrease: 0,
        amcAmountSkipped: 1,
      });
      expect(summary.totalAmcAmountSkipped).toBe(1);
    });

    it('an AMC whose amount covers only the base (total_cost excludes the add-on) gets every delta', async () => {
      const { amc } = await seedAmc(
        { total_cost: 1_000_000, amount: 200_000, amc_percentage: 20 },
        all,
      );

      const summary = await migrateAddonAmcRate(db(), { apply: true });

      expect((await amcDoc(amc)).amount).toBe(236_000); // 200,000 + 10,000 + 20,000 + 6,000
      expect(summary.orders[0]).toMatchObject({
        amcAmountIncrease: 36_000,
        amcAmountSkipped: 0,
      });
      expect(summary.totalAmcAmountSkipped).toBe(0);
    });

    it('a Review-shaped AMC (total_cost holds the add-ons but amount is the base only) still gets every delta', async () => {
      const { amc } = await seedAmc(
        { total_cost: 1_150_000, amount: 200_000, amc_percentage: 20 },
        all,
      );

      const summary = await migrateAddonAmcRate(db(), { apply: true });

      expect((await amcDoc(amc)).amount).toBe(236_000);
      expect(summary.orders[0]).toMatchObject({ amcAmountSkipped: 0 });
    });

    it('uses the order rate when the AMC has no amc_percentage, and its own amc_percentage when it has one', async () => {
      const missing = await seedAmc(
        { ...tillYearAmc, amc_percentage: undefined },
        { licence: true },
      );
      expect((await amcDoc(missing.amc)).amc_percentage).toBeUndefined();

      const summary = await migrateAddonAmcRate(db(), { apply: true });

      // 1,150,000 x 20% (order rate) = 230,000: priced
      expect((await amcDoc(missing.amc)).amount).toBe(230_000);
      expect(summary.orders[0]).toMatchObject({ amcAmountSkipped: 1 });

      // the same amount against its own 10% is not 10% of 1,150,000: not priced
      const own = await seedAmc(
        { ...tillYearAmc, amc_percentage: 10 },
        { licence: true },
      );
      await migrateAddonAmcRate(db(), { apply: true });
      expect((await amcDoc(own.amc)).amount).toBe(240_000); // 230,000 + licence 10,000
    });

    it('"priced" means within 1 rupee of total_cost x rate / 100', async () => {
      const near = await seedAmc(
        { ...tillYearAmc, amount: 230_000.9 },
        { licence: true },
      ); // 0.90 off: priced
      const far = await seedAmc(
        { ...tillYearAmc, amount: 229_998 },
        { licence: true },
      ); // 2 off: not priced

      await migrateAddonAmcRate(db(), { apply: true });

      expect((await amcDoc(near.amc)).amount).toBe(230_000.9);
      expect((await amcDoc(far.amc)).amount).toBe(239_998);
    });

    it('is idempotent: a second run changes nothing', async () => {
      const { amc } = await seedAmc(tillYearAmc, all, [
        h.fx.amcPayment('2027-01-01', '2027-04-01', 'to_be_created', 230_000, {
          total_cost: 1_150_000,
        }),
      ]);
      await migrateAddonAmcRate(db(), { apply: true });
      const afterFirst = await everything();
      expect((await amcDoc(amc)).amount).toBe(236_000);

      const second = await migrateAddonAmcRate(db(), { apply: true });

      expect(await everything()).toEqual(afterFirst);
      expect(second.orders).toEqual([]);
      expect(second.totalAmcAmountIncrease).toBe(0);
      expect(second.totalAmcAmountSkipped).toBe(0);
    });

    it('the summary counts the AMCs left alone per order and in total, dry run and apply alike, and prints them', async () => {
      await seedAmc(tillYearAmc, all);

      const dry = await migrateAddonAmcRate(db(), { apply: false });
      const applied = await migrateAddonAmcRate(db(), { apply: true });

      expect(applied.orders).toEqual(dry.orders);
      expect(dry.totalAmcAmountSkipped).toBe(1);
      expect(applied.totalAmcAmountSkipped).toBe(1);
      const text = formatAddonAmcMigrationSummary(applied).join('\n');
      expect(text).toContain('AMC amount already priced (skipped)');
      expect(text).toContain(
        'AMC amounts skipped (licence / customization already priced at the order rate): 1',
      );
    });
  });
});
