import { useHarness } from '@test/support/harness';
import { freezeToday, ist } from '@test/support/dates';

// The job (OrderService.updateAMCPayments, every 2 hours) adds the next AMC
// payment once the last one has ended. "Today" is 9 Dec 2026.
describe('AMC payments job (OrderService.updateAMCPayments)', () => {
  const h = useHarness();
  beforeEach(() => freezeToday('2026-12-09'));

  const seed = async (
    payments: any[],
    orderOver: any = {},
    clientOver: any = {},
  ) => {
    const client = await h.fx.client(clientOver);
    const order = await h.fx.order(client, orderOver);
    const amc = await h.fx.amc(client, order, payments);
    return { client, order, amc };
  };
  const payments = (amc: any) => h.fx.storedPayments(amc);

  it('adds the next cycle once the last payment has ended: total cost and AMC amount include every add-on', async () => {
    // Rule: AMC amount = order AMC % of the base cost + the own AMC amount of each add-on
    const { order, amc } = await seed([
      h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    ]);
    const customization = await h.fx.customization(order, {
      cost: 100_000,
      amc_rate: { percentage: 15, amount: 15_000 },
    });
    const licence = await h.fx.license(order, {
      total_license: 2,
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

    const result = await h.orderService.updateAMCPayments();

    expect(result).toMatchObject({
      processed: 1,
      updated: 1,
      skipped: 0,
      errors: 0,
      newPaymentsAdded: 1,
    });
    const rows = await payments(amc);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      from_date: ist('2026-04-01'),
      to_date: ist('2027-04-01'),
      status: 'to_be_created',
      amc_rate_applied: 20,
      total_cost: 1_150_000, // 1,000,000 + 100,000 + 2 x 10,000 + 30,000
      amc_rate_amount: 224_000, // 200,000 + 15,000 + 3,000 + 6,000
    });
    const doc = await h.fx.raw(h.models.amc, amc._id);
    expect([doc.amount, doc.total_cost]).toEqual([224_000, 1_150_000]);
  });

  it('does nothing while the last payment has not ended', async () => {
    const { amc } = await seed([
      h.fx.amcPayment('2026-04-01', '2027-04-01', 'to_be_created', 200_000),
    ]);
    const result = await h.orderService.updateAMCPayments();
    expect(result).toMatchObject({
      processed: 1,
      updated: 0,
      skipped: 1,
      newPaymentsAdded: 0,
    });
    expect(await payments(amc)).toHaveLength(1);
  });

  it('skips an AMC that has no payments yet and an AMC whose order has no AMC start date', async () => {
    await seed([]);
    await seed([h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000)], {
      amc_start_date: undefined,
    });
    const result = await h.orderService.updateAMCPayments();
    expect(result).toMatchObject({
      processed: 2,
      updated: 0,
      skipped: 2,
      errors: 0,
    });
  });

  it('skips an AMC whose order no longer exists instead of failing the run', async () => {
    const { order } = await seed([
      h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    ]);
    await h.models.order.collection.deleteOne({ _id: order._id });

    const result = await h.orderService.updateAMCPayments();

    expect(result).toMatchObject({
      processed: 1,
      updated: 0,
      skipped: 1,
      errors: 0,
    });
  });

  it('follows the cycle length of the client (3 months)', async () => {
    const { amc } = await seed(
      [h.fx.amcPayment('2026-06-01', '2026-09-01', 'paid', 50_000)],
      { amc_start_date: ist('2026-06-01') },
      { amc_frequency_in_months: 3 },
    );
    await h.orderService.updateAMCPayments();
    const rows = await payments(amc);
    expect(rows).toHaveLength(2);
    expect([rows[1].from_date, rows[1].to_date]).toEqual([
      ist('2026-09-01'),
      ist('2026-12-01'),
    ]);
  });

  it('an agreement that runs past the last payment gets every cycle up to its end date', async () => {
    const { amc } = await seed(
      [
        h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
        h.fx.amcPayment('2026-04-01', '2027-04-01', 'to_be_created', 200_000),
      ],
      {
        agreements: [
          {
            start: ist('2025-04-01'),
            end: ist('2029-03-31'),
            document: 'k___agreement.pdf',
          },
        ],
      },
    );

    const result = await h.orderService.updateAMCPayments();

    expect(result).toMatchObject({ updated: 2, newPaymentsAdded: 2 });
    const rows = await payments(amc);
    expect(rows).toHaveLength(4);
    expect(rows.map((p: any) => p.from_date)).toEqual([
      ist('2025-04-01'),
      ist('2026-04-01'),
      ist('2027-04-01'),
      ist('2028-04-01'),
    ]);
  });

  it('an agreement already covered by the payments adds nothing while the last payment is still running', async () => {
    const { amc } = await seed(
      [h.fx.amcPayment('2026-04-01', '2027-04-01', 'to_be_created', 200_000)],
      {
        agreements: [
          {
            start: ist('2026-04-01'),
            end: ist('2027-03-31'),
            document: 'k___agreement.pdf',
          },
        ],
      },
    );
    const result = await h.orderService.updateAMCPayments();
    expect(result).toMatchObject({ updated: 0, skipped: 1 });
    expect(await payments(amc)).toHaveLength(1);
  });

  it('an agreement that has expired does not stop the AMC: once the last payment has ended the next cycle is added as usual', async () => {
    // Agreement ended 31 Mar 2026, the last payment ended 1 Apr 2026: the agreement
    // needs no more cycles (its end year is not after the last payment's), so the
    // normal "last payment has ended" rule applies.
    const { amc } = await seed(
      [h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000)],
      {
        agreements: [
          {
            start: ist('2025-04-01'),
            end: ist('2026-03-31'),
            document: 'k___agreement.pdf',
          },
        ],
      },
    );

    const result = await h.orderService.updateAMCPayments();

    expect(result).toMatchObject({
      processed: 1,
      updated: 1,
      skipped: 0,
      errors: 0,
      newPaymentsAdded: 1,
    });
    const rows = await payments(amc);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      from_date: ist('2026-04-01'),
      to_date: ist('2027-04-01'),
      status: 'to_be_created',
    });
  });

  it('an AMC that is several cycles behind catches up one cycle per run, without gaps or duplicates', async () => {
    const { amc } = await seed([
      h.fx.amcPayment('2023-04-01', '2024-04-01', 'paid', 200_000),
    ]);
    await h.orderService.updateAMCPayments();
    expect(await payments(amc)).toHaveLength(2);
    await h.orderService.updateAMCPayments();
    const rows = await payments(amc);
    expect(rows).toHaveLength(3);
    expect(rows.map((p: any) => [p.from_date, p.to_date])).toEqual([
      [ist('2023-04-01'), ist('2024-04-01')],
      [ist('2024-04-01'), ist('2025-04-01')],
      [ist('2025-04-01'), ist('2026-04-01')],
    ]);
  });

  it('finishes writing the new payment before it reports, so a failed write is not lost', async () => {
    // Past behaviour: createNewPayment was not awaited. The job reported "done" while the
    // write was still running, and a failing write became an unhandled rejection.
    await seed([h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000)]);
    let finished = false;
    const spy = jest
      .spyOn(h.orderService as any, 'createNewPayment')
      .mockImplementation(
        () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              finished = true;
              resolve();
            }, 100),
          ),
      );

    try {
      await h.orderService.updateAMCPayments();
      expect(finished).toBe(true);
    } finally {
      spy.mockRestore(); // the service is shared by the whole file
    }
  });

  it('counts a payment that could not be written as an error, logs it and reports nothing as added', async () => {
    h.allowErrors();
    const { amc } = await seed([
      h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    ]);
    const spy = jest
      .spyOn(h.orderService as any, 'createNewPayment')
      .mockRejectedValue(new Error('db down'));

    try {
      const result = await h.orderService.updateAMCPayments();

      expect(result).toMatchObject({
        processed: 1,
        updated: 0,
        skipped: 0,
        errors: 1,
        newPaymentsAdded: 0,
      });
      expect(h.logger.error).toHaveBeenCalledTimes(1);
      expect(String(h.logger.error.mock.calls[0][0])).toContain('db down');
      expect(await payments(amc)).toHaveLength(1);
    } finally {
      spy.mockRestore(); // the service is shared by the whole file
    }
  });
});
