import { Types } from 'mongoose';
import { useHarness } from '@test/support/harness';
import { freezeToday, ist } from '@test/support/dates';

// "Today" is frozen at 9 Dec 2026 (noon, India): the schedule runs up to the end of next year.
describe('AMC schedule: "Review and Add Payments" (getAmcReviewByOrderId)', () => {
  const h = useHarness();
  beforeEach(() => freezeToday('2026-12-09'));

  const day = (iso: string) => ist(iso).toDateString();
  const review = (order: any) =>
    h.orderService.getAmcReviewByOrderId(String(order._id));
  const shape = (rows: any[]) =>
    rows.map((p) => [
      p.from_date,
      p.to_date,
      p.status,
      p.amc_rate_applied,
      p.amc_rate_amount,
      p.total_cost,
    ]);

  const seed = async (orderOver: any = {}) => {
    const client = await h.fx.client();
    const order = await h.fx.order(client, {
      amc_start_date: ist('2024-04-01'),
      ...orderOver,
    });
    await h.fx.amc(client, order);
    return { client, order };
  };

  it('offers one payment per cycle from the AMC start date to the end of next year; only the last one is to be created', async () => {
    const { order } = await seed();
    expect(shape(await review(order))).toEqual([
      [day('2024-04-01'), day('2025-04-01'), 'paid', 20, 200_000, 1_000_000],
      [day('2025-04-01'), day('2026-04-01'), 'paid', 20, 200_000, 1_000_000],
      [
        day('2026-04-01'),
        day('2027-04-01'),
        'to_be_created',
        20,
        200_000,
        1_000_000,
      ],
    ]);
  });

  it('an AMC that starts in the future still gets its first payment period', async () => {
    const { order } = await seed({ amc_start_date: ist('2028-04-01') });
    expect(shape(await review(order))).toEqual([
      [
        day('2028-04-01'),
        day('2029-04-01'),
        'to_be_created',
        20,
        200_000,
        1_000_000,
      ],
    ]);
  });

  it('customizations, licences and additional services raise the cost and the AMC amount from the cycle that starts on or after their purchase, the purchase day itself included', async () => {
    // Rule: each add-on contributes its OWN AMC amount (not the order percentage applied again).
    // Every add-on is bought on the first day of a cycle, so "on" counts from that very cycle.
    const { order } = await seed();
    const customization = await h.fx.customization(order, {
      cost: 100_000,
      purchased_date: ist('2026-04-01'),
      amc_rate: { percentage: 20, amount: 20_000 },
    });
    const licence = await h.fx.license(order, {
      total_license: 2,
      purchase_date: ist('2025-04-01'),
      amc_rate: { percentage: 20, amount: 4_000 },
    });
    const service = await h.fx.additionalService(order, {
      cost: 30_000,
      date: { start: ist('2026-04-01'), end: ist('2026-04-30') },
      amc_rate: { percentage: 20, amount: 6_000 },
    });
    await h.fx.attachAddOns(order, {
      customizations: [customization],
      licenses: [licence],
      additional_services: [service],
    });

    expect(
      shape(await review(order)).map(([from, , , , amount, total]) => [
        from,
        amount,
        total,
      ]),
    ).toEqual([
      [day('2024-04-01'), 200_000, 1_000_000], // before every purchase
      [day('2025-04-01'), 204_000, 1_020_000], // + licence (2 x 10,000, bought 1 Apr 2025)
      [day('2026-04-01'), 230_000, 1_150_000], // + customization 100,000 + service 30,000, both bought 1 Apr 2026
    ]);
  });

  it('an add-on bought in the middle of a cycle is first counted in the next cycle', async () => {
    const { order } = await seed();
    const customization = await h.fx.customization(order, {
      cost: 100_000,
      purchased_date: ist('2025-06-01'),
      amc_rate: { percentage: 20, amount: 20_000 },
    });
    const licence = await h.fx.license(order, {
      total_license: 2,
      purchase_date: ist('2025-06-01'),
      amc_rate: { percentage: 20, amount: 4_000 },
    });
    const service = await h.fx.additionalService(order, {
      cost: 30_000,
      date: { start: ist('2025-06-01'), end: ist('2025-06-30') },
      amc_rate: { percentage: 20, amount: 6_000 },
    });
    await h.fx.attachAddOns(order, {
      customizations: [customization],
      licenses: [licence],
      additional_services: [service],
    });

    expect(
      shape(await review(order)).map(([from, , , , amount, total]) => [
        from,
        amount,
        total,
      ]),
    ).toEqual([
      [day('2024-04-01'), 200_000, 1_000_000],
      [day('2025-04-01'), 200_000, 1_000_000], // bought 1 Jun 2025: not in the cycle that began 1 Apr 2025
      [day('2026-04-01'), 230_000, 1_150_000], // all three from the next cycle
    ]);
  });

  it('applies the AMC rate history: a cycle in the year a rate was replaced keeps the old rate', async () => {
    const { order } = await seed({
      amc_rate: { percentage: 25, amount: 250_000 },
      amc_rate_history: [
        { percentage: 20, amount: 200_000, date: ist('2025-04-01') },
      ],
    });
    expect(
      (await review(order)).map((p: any) => [
        p.amc_rate_applied,
        p.amc_rate_amount,
      ]),
    ).toEqual([
      [20, 200_000],
      [20, 200_000],
      [25, 250_000],
    ]);
  });

  it('leaves out the cycle that lies completely inside a period the order was inactive', async () => {
    const { order } = await seed({
      status_logs: [
        { from: 'active', to: 'inactive', date: ist('2025-04-01') },
        { from: 'inactive', to: 'active', date: ist('2026-04-01') },
      ],
    });
    // 2025-26 lies completely inside the inactive period and is left out; the cycles
    // before and after only touch its first and last day (no overlap), so they stay
    expect(
      (await review(order)).map((p: any) => [p.from_date, p.is_inactive]),
    ).toEqual([
      [day('2024-04-01'), false],
      [day('2026-04-01'), false],
    ]);
  });

  it('an order that went inactive and never came back gets no payment for a cycle that is mostly after that date', async () => {
    const { order } = await seed({
      status: 'inactive',
      status_logs: [
        { from: 'active', to: 'inactive', date: ist('2025-10-01') },
      ],
    });
    // Cycle 2026-27 is 252 days before today (open end of the inactive period) and 113 days after: dropped
    expect((await review(order)).map((p: any) => p.from_date)).toEqual([
      day('2024-04-01'),
      day('2025-04-01'),
    ]);
  });
});

describe('AMC schedule: creating payments up to a year (createAmcPaymentsTillYear)', () => {
  const h = useHarness();
  beforeEach(() => freezeToday('2026-12-09'));

  const seedAmc = async (payments: any[] = [], orderOver: any = {}) => {
    const client = await h.fx.client();
    const order = await h.fx.order(client, {
      amc_start_date: ist('2025-04-01'),
      ...orderOver,
    });
    const amc = await h.fx.amc(client, order, payments);
    return { client, order, amc };
  };
  const stored = (amc: any) => h.fx.storedPayments(amc);

  it('the first AMC of an order (no payments yet) gets its opening schedule, then every year up to the requested one', async () => {
    const { amc } = await seedAmc();
    const result = await h.orderService.createAmcPaymentsTillYear(
      String(amc._id),
      2029,
      { createOpening: true },
    );

    expect(result).toMatchObject({
      newPaymentsCreated: 4,
      totalPayments: 4,
      tillYear: 2029,
    });
    const payments = await stored(amc);
    expect(payments.map((p: any) => [p.from_date, p.status])).toEqual([
      [ist('2025-04-01'), 'paid'],
      [ist('2026-04-01'), 'to_be_created'],
      [ist('2027-04-01'), 'to_be_created'],
      [ist('2028-04-01'), 'to_be_created'],
    ]);
    expect(payments[3]).toMatchObject({
      to_date: ist('2029-04-01'),
      amc_rate_applied: 20,
      amc_rate_amount: 200_000,
    });
  });

  it('the bulk run never invents payments for an AMC that has none, and extends the others', async () => {
    const empty = await seedAmc();
    const running = await seedAmc([
      h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    ]);

    const result =
      await h.orderService.createAmcPaymentsTillYearForAllAmcs(2028);

    expect(result).toMatchObject({
      totalAmcsProcessed: 2,
      successfulAmcs: 2,
      failedAmcs: 0,
      totalNewPaymentsCreated: 2,
    });
    expect(await stored(empty.amc)).toHaveLength(0);
    expect(await stored(running.amc)).toHaveLength(3);
  });

  it('running it again for the same year changes nothing', async () => {
    const { amc } = await seedAmc([
      h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    ]);
    await h.orderService.createAmcPaymentsTillYear(String(amc._id), 2028);
    const again = await h.orderService.createAmcPaymentsTillYear(
      String(amc._id),
      2028,
    );

    expect(again.newPaymentsCreated).toBe(0);
    expect(await stored(amc)).toHaveLength(3);
  });

  // Current behaviour, pending a product decision: createAmcPaymentsTillYear recomputes the amount from the order % and ignores additional services, while the daily job and Review add each add-on's own AMC amount.
  it('new payments are the order % of base cost + customizations + licences; the add-ons own AMC amounts and the additional services are ignored (current behaviour)', async () => {
    const { order, amc } = await seedAmc([
      h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    ]);
    const customization = await h.fx.customization(order, {
      cost: 100_000,
      amc_rate: { percentage: 15, amount: 15_000 },
    });
    const licence = await h.fx.license(order, {
      total_license: 2, // 2 x 10,000
      amc_rate: { percentage: 15, amount: 3_000 },
    });
    const service = await h.fx.additionalService(order, {
      cost: 30_000,
      amc_rate: { percentage: 20, amount: 6_000 },
    });
    await h.fx.attachAddOns(order, {
      customizations: [customization],
      licenses: [licence],
      additional_services: [service],
    });

    await h.orderService.createAmcPaymentsTillYear(String(amc._id), 2027);

    const payments = await stored(amc);
    expect(payments).toHaveLength(2);
    expect(payments[1]).toMatchObject({
      status: 'to_be_created',
      amc_rate_applied: 20,
      total_cost: 1_120_000, // 1,000,000 + 100,000 + 2 x 10,000; the 30,000 service is left out
      amc_rate_amount: 224_000, // 20% of 1,120,000 (the daily job would give 200,000 + 15,000 + 3,000 + 6,000)
    });
    const doc = await h.fx.raw(h.models.amc, amc._id);
    expect([doc.amount, doc.total_cost]).toEqual([224_000, 1_120_000]);
  });

  it('refuses an invalid year, an unknown AMC and an order without a real AMC start date', async () => {
    h.allowErrors();
    const { amc } = await seedAmc([
      h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    ]);
    await expect(
      h.orderService.createAmcPaymentsTillYear(String(amc._id), 1999),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      h.orderService.createAmcPaymentsTillYear(
        String(new Types.ObjectId()),
        2028,
      ),
    ).rejects.toMatchObject({ status: 404 });

    const placeholder = await seedAmc([], { amc_start_date: new Date(0) });
    await expect(
      h.orderService.createAmcPaymentsTillYear(
        String(placeholder.amc._id),
        2028,
        { createOpening: true },
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
