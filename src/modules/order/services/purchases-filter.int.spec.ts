import { useHarness } from '@test/support/harness';
import { ist } from '@test/support/dates';

// The Purchases list and its financial-year filter (buildOrderFilterQuery behind
// loadAllOrdersWithAttributes), on production-shaped data: client_id as a string,
// ISO-string invoice dates, licences pointing at their order by a string.
describe('Purchases list: financial year, inactive window, client and product filters', () => {
  const h = useHarness();

  const FY26 = {
    startDate: ist('2026-04-01'),
    endDate: new Date(2027, 2, 31, 23, 59, 59, 999),
  };
  const FY25 = {
    startDate: ist('2025-04-01'),
    endDate: new Date(2026, 2, 31, 23, 59, 59, 999),
  };

  const seed = async () => {
    const { fx, models } = h;
    const lars = await fx.product({ name: 'Laser Audit', short_name: 'LARS' });
    const licm = await fx.product({
      name: 'Licence Manager',
      short_name: 'LICM',
    });
    const parent = await fx.client({
      name: 'Group Holdings',
      is_parent_company: true,
    });
    const alpha = await fx.client({ name: 'Alpha Pharma' });
    const beta = await fx.client({
      name: 'Beta Logistics',
      parent_company_id: parent._id,
    });
    const gamma = await fx.client({
      name: 'Gamma Steel',
      parent_company_id: String(parent._id),
    }); // legacy: a string
    const delta = await fx.client({
      name: 'Delta Labs',
      inactive_date: ist('2026-01-01'),
    });
    const base = (product: any, over: any = {}) => ({
      products: [product._id],
      amc_start_date: undefined,
      ...over,
    });

    // matched by: purchase date / an invoiced term / an AMC period / a licence / no status at all / end-of-day bound
    const p1 = await fx.order(
      alpha,
      base(lars, { purchased_date: ist('2026-05-10') }),
    );
    const p2 = await fx.order(
      alpha,
      base(lars, {
        purchased_date: ist('2024-04-01'),
        payment_terms: [
          fx.orderTerm('Advance', 100_000, 'invoice', '2026-06-01'),
        ],
      }),
    );
    const p3 = await fx.order(
      beta,
      base(licm, { purchased_date: ist('2023-04-01') }),
    );
    await fx.amc(beta, p3, [
      fx.amcPayment('2026-01-01', '2027-01-01', 'paid', 200_000),
    ]);
    const p4 = await fx.order(
      gamma,
      base(licm, { purchased_date: ist('2023-01-01') }),
    );
    await fx.license(p4, { purchase_date: ist('2026-08-01') });
    const p8 = await fx.order(
      beta,
      base(lars, { purchased_date: ist('2026-07-01'), status: undefined }),
    );
    await models.order.collection.updateOne(
      { _id: p8._id },
      { $set: { products: [String(lars._id)] } },
    ); // legacy: strings
    const p10 = await fx.order(
      alpha,
      base(lars, { purchased_date: new Date('2027-03-31T08:30:00.000Z') }),
    ); // 14:00 on 31 Mar
    // not matched, or hidden
    const p5 = await fx.order(
      alpha,
      base(lars, { purchased_date: ist('2024-01-01') }),
    );
    await fx.amc(alpha, p5, [
      fx.amcPayment('2024-01-01', '2025-01-01', 'paid', 200_000),
    ]);
    const p6 = await fx.order(
      beta,
      base(lars, {
        purchased_date: ist('2025-01-01'),
        status: 'inactive',
        status_logs: [
          { from: 'active', to: 'inactive', date: ist('2026-01-15') },
        ],
      }),
    );
    await fx.amc(beta, p6, [
      fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    ]);
    const p7 = await fx.order(
      alpha,
      base(lars, { purchased_date: ist('2026-06-10'), status: 'inactive' }),
    ); // no date on record
    const p9 = await fx.order(
      delta,
      base(lars, { purchased_date: ist('2026-05-20') }),
    ); // client inactive since 1 Jan 2026
    const p11 = await fx.order(
      alpha,
      base(lars, { purchased_date: new Date('2027-03-31T18:30:00.000Z') }),
    ); // 1 Apr 2027, 00:00 IST
    return {
      alpha,
      beta,
      gamma,
      delta,
      parent,
      p1,
      p2,
      p3,
      p4,
      p5,
      p6,
      p7,
      p8,
      p9,
      p10,
      p11,
    };
  };
  let w: Awaited<ReturnType<typeof seed>>;
  beforeEach(async () => {
    w = await seed();
  });

  const list = (filters: any = {}, page = 1, limit = 50) =>
    h.orderService.loadAllOrdersWithAttributes(page, limit, filters);
  const idsOf = async (filters: any) =>
    (await list(filters)).purchases.map((p: any) => String(p._id)).sort();
  const expectOrders = (actual: string[], ...orders: any[]) =>
    expect(actual).toEqual(orders.map((o) => String(o._id)).sort());

  it('FY26-27 lists an order purchased in it, with a term invoiced in it, an AMC period or a licence in it, or with no status', async () => {
    expectOrders(await idsOf(FY26), w.p1, w.p2, w.p3, w.p4, w.p8, w.p10);
  });

  it('FY26-27 hides orders with no activity in it, orders and clients that went inactive before it, and inactive orders with no date on record', async () => {
    const ids = await idsOf(FY26);
    for (const hidden of [w.p5, w.p6, w.p7, w.p9])
      expect(ids).not.toContain(String(hidden._id));
    // "include cancelled" shows the inactive ones again, but still not an order with nothing in the FY
    expectOrders(
      await idsOf({ ...FY26, includeCancelled: true }),
      w.p1,
      w.p2,
      w.p3,
      w.p4,
      w.p8,
      w.p10,
      w.p6,
      w.p7,
      w.p9,
    );
  });

  it('an earlier FY still shows the order that went inactive later; All Years shows everything', async () => {
    expectOrders(await idsOf(FY25), w.p3, w.p6); // p6 went inactive on 15 Jan 2026, p3 has an AMC period running to 2027
    expect(await idsOf({})).toHaveLength(11);
  });

  it('the FY end bound is inclusive to the last millisecond: 31 Mar 14:00 is in, 1 Apr 00:00 is out', async () => {
    // The Purchases / Outstanding pickers must send the END of 31 March (23:59:59.999), not its midnight
    const ids = await idsOf(FY26);
    expect(ids).toContain(String(w.p10._id));
    expect(ids).not.toContain(String(w.p11._id));
    const next = await idsOf({
      startDate: ist('2027-04-01'),
      endDate: new Date(2028, 2, 31, 23, 59, 59, 999),
    });
    expect(next).toContain(String(w.p11._id));
  });

  it('client filters find orders whose client_id is a string: by id, by name and by parent company (children stored both ways)', async () => {
    // Past bug: filters assumed ObjectId while production stores Order.client_id as a string
    expectOrders(
      await idsOf({ ...FY26, clientId: String(w.alpha._id) }),
      w.p1,
      w.p2,
      w.p10,
    );
    expectOrders(await idsOf({ ...FY26, clientName: 'gamma' }), w.p4);
    expectOrders(
      await idsOf({ ...FY26, parentCompanyId: String(w.parent._id) }),
      w.p3,
      w.p8,
      w.p4,
    );
    expect(await idsOf({ ...FY26, clientId: String(w.delta._id) })).toEqual([]); // inactive before the FY
  });

  it('a product filter by short name finds orders whose products are stored as ObjectIds or as strings', async () => {
    expectOrders(await idsOf({ ...FY26, productId: 'LICM' }), w.p3, w.p4);
    expectOrders(
      await idsOf({ ...FY26, productId: 'LARS' }),
      w.p1,
      w.p2,
      w.p8,
      w.p10,
    ); // p8 holds its product as a string
  });

  it('the AMC type with a date range keeps orders with an AMC payment period in it', async () => {
    expectOrders(await idsOf({ ...FY26, types: 'amc' }), w.p3);
  });

  describe('orders purchased long before the FY, matched only through a sub-item or the AMC start date', () => {
    const baseFy26 = () => [w.p1, w.p2, w.p3, w.p4, w.p8, w.p10];
    const purchasedIn2023 = async (clientName: string) => {
      const client = await h.fx.client({ name: clientName });
      const order = await h.fx.order(client, {
        purchased_date: ist('2023-04-01'),
      });
      return { client, order };
    };

    it('a customization invoiced in the FY matches, one dated before it does not', async () => {
      const invoiced = await purchasedIn2023('Customization invoiced');
      await h.fx.customization(invoiced.order, {
        purchased_date: ist('2025-01-01'),
        invoice_date: ist('2026-09-01'),
      }); // only its invoice date is in the FY
      const before = await purchasedIn2023('Customization before the FY');
      await h.fx.customization(before.order, {
        purchased_date: ist('2025-01-01'),
        invoice_date: ist('2025-02-01'),
      });

      expectOrders(await idsOf(FY26), ...baseFy26(), invoiced.order);
    });

    it('an additional service purchased in the FY matches, one dated before it does not', async () => {
      const inFy = await purchasedIn2023('Service purchased in the FY');
      await h.fx.additionalService(inFy.order, {
        purchased_date: ist('2026-11-15'),
      }); // no invoice date: matched by its purchase date
      const before = await purchasedIn2023('Service before the FY');
      await h.fx.additionalService(before.order, {
        purchased_date: ist('2025-02-01'),
      });

      expectOrders(await idsOf(FY26), ...baseFy26(), inFy.order);
    });

    it('an AMC whose start date is in the FY matches even when none of its payment periods is; one that started before it does not', async () => {
      const oldPeriod = () => [
        h.fx.amcPayment('2024-01-01', '2025-01-01', 'paid', 200_000),
      ];
      const inFy = await purchasedIn2023('AMC started in the FY');
      await h.fx.amc(inFy.client, inFy.order, oldPeriod(), {
        start_date: ist('2026-06-01'),
      });
      const before = await purchasedIn2023('AMC started before the FY');
      await h.fx.amc(before.client, before.order, oldPeriod(), {
        start_date: ist('2025-06-01'),
      });

      expectOrders(await idsOf(FY26), ...baseFy26(), inFy.order);
    });
  });

  it('shows the client name and the licences dated in the FY; paging counts every match', async () => {
    const first = await list(FY26, 1, 4);
    expect(first.pagination).toEqual({
      total: 6,
      page: 1,
      limit: 4,
      pages: 2,
      hasNextPage: true,
      hasPreviousPage: false,
    });
    const second = await list(FY26, 2, 4);
    expect(second.purchases).toHaveLength(2);

    const all = (await list(FY26)).purchases;
    const gamma = all.find((p: any) => String(p._id) === String(w.p4._id));
    expect(gamma.client_id.name).toBe('Gamma Steel');
    expect(gamma.licenses).toHaveLength(1);
    expect(gamma.has_licenses).toBe(true);
    const alpha = all.find((p: any) => String(p._id) === String(w.p1._id));
    expect(alpha.has_licenses).toBe(false);
  });
});
