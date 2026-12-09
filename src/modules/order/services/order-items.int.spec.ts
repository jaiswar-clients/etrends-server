import * as fs from 'fs';
import * as path from 'path';
import { useHarness } from '@test/support/harness';
import { ist, istIso } from '@test/support/dates';

// Licences, customizations and additional services: payment terms, the summary
// fields kept on the item, the roll-up into the parent AMC, file keys.
describe('Licences, customizations and additional services (OrderService)', () => {
  const h = useHarness();

  const seed = async () => {
    const product = await h.fx.product();
    const client = await h.fx.client();
    const order = await h.fx.order(client, { products: [product._id] }); // base 1,000,000, AMC 200,000
    const amc = await h.fx.amc(client, order);
    return { product, client, order, amc };
  };
  const amcTotals = async (amc: any) => {
    const doc = await h.fx.raw(h.models.amc, amc._id);
    return [doc.total_cost, doc.amount];
  };
  const licenceBody = (product: any, over: any = {}) => ({
    product_id: String(product._id),
    cost_per_license: 10_000,
    total_license: 5,
    purchase_date: istIso('2026-09-01'),
    purchase_order_number: 'PO-77',
    purchase_order_document: 'http://10.0.77.201:3000/v1/files/k___po.pdf',
    amc_percentage: 10,
    payment_terms: [
      {
        name: 'Advance',
        percentage_from_base_cost: 40,
        status: 'paid',
        invoice_number: 'INV-7',
        invoice_date: istIso('2026-09-02'),
        payment_receive_date: istIso('2026-09-20'),
        invoice_document: 'http://api.test/v1/files/k___inv.pdf',
      },
      {
        name: 'Balance',
        percentage_from_base_cost: 60,
        status: 'to_be_created',
      },
    ],
    ...over,
  });

  it('a licence with payment terms: amounts from the percentages, summary on the item, bare file keys, own AMC amount', async () => {
    const { product, order, amc } = await seed();

    const licence = await h.orderService.addLicense(
      String(order._id),
      licenceBody(product) as any,
    );

    const stored = await h.fx.raw(h.models.license, licence._id);
    expect(typeof stored.order_id).toBe('string'); // licences point at their order by a string
    expect(stored).toMatchObject({
      total_license: 5,
      rate: { amount: 10_000 },
      purchase_order_number: 'PO-77',
      purchase_order_document: 'k___po.pdf',
      amc_rate: { percentage: 10, amount: 5_000 }, // 10% of 50,000
      // summary kept on the item: one term invoiced, one open
      payment_status: 'invoice',
      invoice_number: 'INV-7',
      invoice_date: ist('2026-09-02'),
      invoice_document: 'k___inv.pdf',
      payment_receive_date: null,
    });
    expect(
      stored.payment_terms.map((t: any) => [
        t.name,
        t.calculated_amount,
        t.status,
      ]),
    ).toEqual([
      ['Advance', 20_000, 'paid'], // 40% of 5 x 10,000
      ['Balance', 30_000, 'to_be_created'],
    ]);
    expect(stored.payment_terms[0].invoice_date).toEqual(ist('2026-09-02')); // item terms hold real Dates
    expect(stored.payment_terms[0].invoice_document).toBe('k___inv.pdf');

    expect(await amcTotals(amc)).toEqual([1_050_000, 205_000]); // + cost, + the licence's own AMC amount
    const owner = await h.fx.raw(h.models.order, order._id);
    expect(owner.licenses.map(String)).toEqual([String(licence._id)]);
  });

  it('marking the last term paid makes the licence paid, with the latest receive date', async () => {
    const { product, order } = await seed();
    const licence = await h.orderService.addLicense(
      String(order._id),
      licenceBody(product) as any,
    );

    const paidBalance = {
      name: 'Balance',
      percentage_from_base_cost: 60,
      status: 'paid',
      invoice_number: 'INV-8',
      invoice_date: istIso('2026-10-01'),
      payment_receive_date: istIso('2026-10-05'),
    };
    const body: any = licenceBody(product);
    await h.orderService.updateLicenseById(String(licence._id), {
      ...body,
      payment_terms: [body.payment_terms[0], paidBalance],
    });

    const stored = await h.fx.raw(h.models.license, licence._id);
    expect(stored).toMatchObject({
      payment_status: 'paid',
      invoice_number: 'INV-7', // the earliest invoiced term
      invoice_date: ist('2026-09-02'),
      payment_receive_date: ist('2026-10-05'), // the latest receive date, only once everything is paid
    });
  });

  it('a customization sent with the old single-invoice fields becomes one 100% term', async () => {
    const { product, order, amc } = await seed();

    const customization = await h.orderService.addCustomization(
      String(order._id),
      {
        product_id: String(product._id),
        cost: 80_000,
        modules: [],
        title: 'Report pack',
        type: 'report',
        purchased_date: istIso('2026-09-01'),
        payment_status: 'invoice',
        invoice_number: 'INV-C',
        invoice_date: istIso('2026-09-05'),
        amc_percentage: 15,
      } as any,
    );

    const stored = await h.fx.raw(h.models.customization, customization._id);
    expect(stored.payment_terms).toHaveLength(1);
    expect(stored.payment_terms[0]).toMatchObject({
      name: 'Full Payment',
      percentage_from_base_cost: 100,
      calculated_amount: 80_000,
      status: 'invoice',
      invoice_number: 'INV-C',
      invoice_date: ist('2026-09-05'),
    });
    expect(stored).toMatchObject({
      payment_status: 'invoice',
      amc_rate: { percentage: 15, amount: 12_000 },
    });
    expect(await amcTotals(amc)).toEqual([1_080_000, 212_000]);
  });

  it('an additional service adds its cost and its own AMC amount to the parent AMC', async () => {
    const { product, order, amc } = await seed();

    const service = await h.orderService.addAdditionalService(
      String(order._id),
      {
        product_id: String(product._id),
        name: 'On-site training',
        date: { start: istIso('2026-11-01'), end: istIso('2026-11-05') },
        cost: 30_000,
        payment_status: 'to_be_created',
        amc_percentage: 10,
      } as any,
    );

    expect(await amcTotals(amc)).toEqual([1_030_000, 203_000]);
    const owner = await h.fx.raw(h.models.order, order._id);
    expect(owner.additional_services.map(String)).toEqual([
      String(service._id),
    ]);
    expect(
      (await h.fx.raw(h.models.additionalService, service._id)).amc_rate,
    ).toMatchObject({ percentage: 10, amount: 3_000 });
  });

  // Client rule 2026-12-09: an add-on without an AMC rate of its own (percentage
  // missing, null or 0) uses the AMC rate of its ORDER (20% in the seed).
  describe('AMC rate of an add-on: its own positive percentage, else the order rate', () => {
    // How each kind of add-on is added; cost 10,000 -> 2,000 at the order rate of 20%.
    const kinds = [
      {
        kind: 'licence',
        model: () => h.models.license,
        add: (product: any, order: any, amc_percentage?: number | null) =>
          h.orderService.addLicense(String(order._id), {
            product_id: String(product._id),
            cost_per_license: 2_500,
            total_license: 4,
            purchase_date: istIso('2026-09-01'),
            ...(amc_percentage === undefined ? {} : { amc_percentage }),
          } as any),
      },
      {
        kind: 'customization',
        model: () => h.models.customization,
        add: (product: any, order: any, amc_percentage?: number | null) =>
          h.orderService.addCustomization(String(order._id), {
            product_id: String(product._id),
            cost: 10_000,
            modules: [],
            title: 'Report pack',
            type: 'report',
            purchased_date: istIso('2026-09-01'),
            ...(amc_percentage === undefined ? {} : { amc_percentage }),
          } as any),
      },
      {
        kind: 'additional service',
        model: () => h.models.additionalService,
        add: (product: any, order: any, amc_percentage?: number | null) =>
          h.orderService.addAdditionalService(String(order._id), {
            product_id: String(product._id),
            name: 'Training',
            date: { start: istIso('2026-11-01'), end: istIso('2026-11-05') },
            cost: 10_000,
            payment_status: 'to_be_created',
            ...(amc_percentage === undefined ? {} : { amc_percentage }),
          } as any),
      },
    ];

    it.each(kinds)(
      'the $kind with a positive AMC percentage uses it as given, not the order rate',
      async ({ add, model }) => {
        const { product, order, amc } = await seed();

        const item = await add(product, order, 5);

        expect((await h.fx.raw(model(), item._id)).amc_rate).toMatchObject({
          percentage: 5,
          amount: 500, // 5% of 10,000, not 20%
        });
        expect(await amcTotals(amc)).toEqual([1_010_000, 200_500]);
      },
    );

    describe.each([
      ['missing', undefined],
      ['0', 0],
      ['null', null],
    ])('AMC percentage %s', (_label, requested) => {
      it.each(kinds)(
        'the $kind uses the order AMC rate (20%) and rolls its amount into the AMC',
        async ({ add, model }) => {
          const { product, order, amc } = await seed();

          const item = await add(product, order, requested as any);

          expect((await h.fx.raw(model(), item._id)).amc_rate).toMatchObject({
            percentage: 20,
            amount: 2_000, // 20% of 10,000
          });
          expect(await amcTotals(amc)).toEqual([1_010_000, 202_000]); // + cost, + its own AMC amount
        },
      );
    });

    it('an add-on sent without an AMC percentage on an order whose own AMC rate is 0 stays at 0%', async () => {
      const product = await h.fx.product();
      const client = await h.fx.client();
      const order = await h.fx.order(client, {
        products: [product._id],
        amc_rate: { percentage: 0, amount: 0 },
      });
      const amc = await h.fx.amc(client, order);

      const licence = await kinds[0].add(product, order);

      expect(
        (await h.fx.raw(h.models.license, licence._id)).amc_rate,
      ).toMatchObject({ percentage: 0, amount: 0 });
      expect(await amcTotals(amc)).toEqual([1_010_000, 0]);
    });

    it('several add-ons sent without a percentage each add their share at the order rate', async () => {
      const { product, order, amc } = await seed();

      for (const { add } of kinds) await add(product, order);

      expect(await amcTotals(amc)).toEqual([1_030_000, 206_000]); // + 3 x 10,000 on the cost, + 3 x 2,000 on the amount
    });
  });

  // Editing an add-on re-applies the rule and moves the parent AMC by the difference.
  describe('editing an add-on re-applies the AMC rate and moves the parent AMC by the difference', () => {
    it('a licence whose cost changes keeps its own percentage: cost and amount of the AMC move by the difference', async () => {
      const { product, order, amc } = await seed();
      const licence = await h.orderService.addLicense(
        String(order._id),
        licenceBody(product) as any, // 5 x 10,000 at 10%
      );
      expect(await amcTotals(amc)).toEqual([1_050_000, 205_000]);

      await h.orderService.updateLicenseById(String(licence._id), {
        total_license: 8, // cost 80,000, no amc_percentage sent
      } as any);

      expect(
        (await h.fx.raw(h.models.license, licence._id)).amc_rate,
      ).toMatchObject({ percentage: 10, amount: 8_000 });
      expect(await amcTotals(amc)).toEqual([1_080_000, 208_000]); // + 30,000 cost, + 3,000 amount
    });

    it('a licence sent with a new positive percentage uses it: the AMC amount moves by the difference, its cost stays', async () => {
      const { product, order, amc } = await seed();
      const licence = await h.orderService.addLicense(
        String(order._id),
        licenceBody(product) as any,
      );

      await h.orderService.updateLicenseById(String(licence._id), {
        amc_percentage: 5,
      } as any);

      expect(
        (await h.fx.raw(h.models.license, licence._id)).amc_rate,
      ).toMatchObject({ percentage: 5, amount: 2_500 });
      expect(await amcTotals(amc)).toEqual([1_050_000, 202_500]); // 205,000 - 5,000 + 2,500
    });

    it('a licence sent with percentage 0 falls back to the order rate (20%)', async () => {
      const { product, order, amc } = await seed();
      const licence = await h.orderService.addLicense(
        String(order._id),
        licenceBody(product) as any,
      );

      await h.orderService.updateLicenseById(String(licence._id), {
        amc_percentage: 0,
      } as any);

      expect(
        (await h.fx.raw(h.models.license, licence._id)).amc_rate,
      ).toMatchObject({ percentage: 20, amount: 10_000 });
      expect(await amcTotals(amc)).toEqual([1_050_000, 210_000]); // 205,000 - 5,000 + 10,000
    });

    it('a customization whose cost changes keeps its own percentage', async () => {
      const { product, order, amc } = await seed();
      const customization = await h.orderService.addCustomization(
        String(order._id),
        {
          product_id: String(product._id),
          cost: 80_000,
          modules: [],
          type: 'report',
          purchased_date: istIso('2026-09-01'),
          amc_percentage: 15,
        } as any,
      );
      expect(await amcTotals(amc)).toEqual([1_080_000, 212_000]);

      await h.orderService.updateCustomizationById(String(customization._id), {
        cost: 100_000,
      } as any);

      expect(
        (await h.fx.raw(h.models.customization, customization._id)).amc_rate,
      ).toMatchObject({ percentage: 15, amount: 15_000 });
      expect(await amcTotals(amc)).toEqual([1_100_000, 215_000]); // + 20,000 cost, + 3,000 amount
    });

    it('an additional service whose cost changes keeps its own percentage', async () => {
      const { product, order, amc } = await seed();
      const service = await h.orderService.addAdditionalService(
        String(order._id),
        {
          product_id: String(product._id),
          name: 'On-site training',
          date: { start: istIso('2026-11-01'), end: istIso('2026-11-05') },
          cost: 30_000,
          payment_status: 'to_be_created',
          amc_percentage: 10,
        } as any,
      );
      expect(await amcTotals(amc)).toEqual([1_030_000, 203_000]);

      await h.orderService.updateAdditionalServiceById(String(service._id), {
        cost: 40_000,
      } as any);

      expect(
        (await h.fx.raw(h.models.additionalService, service._id)).amc_rate,
      ).toMatchObject({ percentage: 10, amount: 4_000 });
      expect(await amcTotals(amc)).toEqual([1_040_000, 204_000]); // + 10,000 cost, + 1,000 amount
    });

    // Items saved before the rule have 0%. The AMC already holds their cost (50,000) and 0 amount.
    const legacy = [
      {
        kind: 'licence',
        model: () => h.models.license,
        create: (order: any) => h.fx.license(order), // 5 x 10,000
        edit: (id: string, amc_percentage?: number) =>
          h.orderService.updateLicenseById(id, {
            cost_per_license: 12_000, // cost 60,000
            ...(amc_percentage === undefined ? {} : { amc_percentage }),
          } as any),
        editWithoutCostChange: (id: string) =>
          h.orderService.updateLicenseById(id, {
            cost_per_license: 10_000,
            total_license: 5,
            purchase_order_number: 'PO-1',
          } as any),
        // the forms always send amc_percentage (0 for an add-on without a rate of its own)
        editLikeTheForm: (id: string, amc_percentage: number) =>
          h.orderService.updateLicenseById(id, {
            cost_per_license: 10_000,
            total_license: 5,
            purchase_order_number: 'PO-1',
            amc_percentage,
          } as any),
      },
      {
        kind: 'customization',
        model: () => h.models.customization,
        create: (order: any) => h.fx.customization(order, { cost: 50_000 }),
        edit: (id: string, amc_percentage?: number) =>
          h.orderService.updateCustomizationById(id, {
            cost: 60_000,
            ...(amc_percentage === undefined ? {} : { amc_percentage }),
          } as any),
        editWithoutCostChange: (id: string) =>
          h.orderService.updateCustomizationById(id, {
            cost: 50_000,
            title: 'Renamed',
          } as any),
        editLikeTheForm: (id: string, amc_percentage: number) =>
          h.orderService.updateCustomizationById(id, {
            cost: 50_000,
            title: 'Renamed',
            amc_percentage,
          } as any),
      },
      {
        kind: 'additional service',
        model: () => h.models.additionalService,
        create: (order: any) => h.fx.additionalService(order, { cost: 50_000 }),
        edit: (id: string, amc_percentage?: number) =>
          h.orderService.updateAdditionalServiceById(id, {
            cost: 60_000,
            ...(amc_percentage === undefined ? {} : { amc_percentage }),
          } as any),
        editWithoutCostChange: (id: string) =>
          h.orderService.updateAdditionalServiceById(id, {
            cost: 50_000,
            name: 'Renamed',
          } as any),
        editLikeTheForm: (id: string, amc_percentage: number) =>
          h.orderService.updateAdditionalServiceById(id, {
            cost: 50_000,
            name: 'Renamed',
            amc_percentage,
          } as any),
      },
    ];
    const seedLegacy = async () => {
      const product = await h.fx.product();
      const client = await h.fx.client();
      const order = await h.fx.order(client, { products: [product._id] });
      const amc = await h.fx.amc(client, order, [], { total_cost: 1_050_000 });
      return { order, amc };
    };

    it.each(legacy)(
      'a 0% $kind whose cost changes takes the order rate (20%): the AMC moves by the new amount, nothing is counted twice',
      async ({ create, edit, model }) => {
        const { order, amc } = await seedLegacy();
        const item = await create(order);

        await edit(String(item._id));

        expect((await h.fx.raw(model(), item._id)).amc_rate).toMatchObject({
          percentage: 20,
          amount: 12_000, // 20% of 60,000
        });
        expect(await amcTotals(amc)).toEqual([1_060_000, 212_000]); // + 10,000 cost, + 12,000 amount (old amount was 0)
      },
    );

    it.each(legacy)(
      'a 0% $kind edited without a change of cost or percentage keeps 0% and leaves the AMC alone',
      async ({ create, editWithoutCostChange, model }) => {
        const { order, amc } = await seedLegacy();
        const item = await create(order);

        await editWithoutCostChange(String(item._id));

        expect((await h.fx.raw(model(), item._id)).amc_rate).toMatchObject({
          percentage: 0,
          amount: 0,
        });
        expect(await amcTotals(amc)).toEqual([1_050_000, 200_000]);
      },
    );

    // The edit forms send amc_percentage on every save (0 when the add-on has no rate of its
    // own). Re-pricing a legacy 0% add-on there would move its AMC amount without moving its
    // payments, and the migration (which only selects 0% add-ons) would then skip it.
    it.each(legacy)(
      'a 0% $kind saved by the form with amc_percentage 0 and the same cost stays at 0% and leaves the AMC alone',
      async ({ create, editLikeTheForm, model }) => {
        const { order, amc } = await seedLegacy();
        const item = await create(order);

        await editLikeTheForm(String(item._id), 0);

        expect((await h.fx.raw(model(), item._id)).amc_rate).toMatchObject({
          percentage: 0,
          amount: 0,
        });
        expect(await amcTotals(amc)).toEqual([1_050_000, 200_000]);
      },
    );

    it.each(legacy)(
      'a 0% $kind saved with a new positive percentage and the same cost is re-priced at it',
      async ({ create, editLikeTheForm, model }) => {
        const { order, amc } = await seedLegacy();
        const item = await create(order);

        await editLikeTheForm(String(item._id), 5);

        expect((await h.fx.raw(model(), item._id)).amc_rate).toMatchObject({
          percentage: 5,
          amount: 2_500, // 5% of 50,000
        });
        expect(await amcTotals(amc)).toEqual([1_050_000, 202_500]);
      },
    );

    it.each(legacy)(
      'a 0% $kind saved with amc_percentage 0 and a new cost takes the order rate (20%)',
      async ({ create, edit, model }) => {
        const { order, amc } = await seedLegacy();
        const item = await create(order);

        await edit(String(item._id), 0);

        expect((await h.fx.raw(model(), item._id)).amc_rate).toMatchObject({
          percentage: 20,
          amount: 12_000,
        });
        expect(await amcTotals(amc)).toEqual([1_060_000, 212_000]);
      },
    );

    it('editing an add-on of an order that has no AMC still saves the item and moves nothing', async () => {
      const product = await h.fx.product();
      const client = await h.fx.client();
      const order = await h.fx.order(client, { products: [product._id] });
      const licence = await h.fx.license(order);

      await h.orderService.updateLicenseById(String(licence._id), {
        total_license: 6,
      } as any);

      expect(await h.fx.raw(h.models.license, licence._id)).toMatchObject({
        total_license: 6,
        amc_rate: { percentage: 20, amount: 12_000 },
      });
    });

    it('an edited add-on is taken out of the AMC by its new share when deleted (the edit is not counted twice)', async () => {
      const { product, order, amc } = await seed();
      const licence = await h.orderService.addLicense(
        String(order._id),
        licenceBody(product) as any,
      );
      await h.orderService.updateLicenseById(String(licence._id), {
        total_license: 8,
        amc_percentage: 5,
      } as any); // cost 80,000 at 5% = 4,000
      expect(await amcTotals(amc)).toEqual([1_080_000, 204_000]);

      await h.orderService.deleteLicenseById(String(licence._id));

      expect(await amcTotals(amc)).toEqual([1_000_000, 200_000]);
    });
  });

  it('deleting add-ons that were added without a percentage takes their share at the order rate back out of the AMC', async () => {
    const { product, order, amc } = await seed();
    const licence = await h.orderService.addLicense(String(order._id), {
      product_id: String(product._id),
      cost_per_license: 100,
      total_license: 2,
      purchase_date: istIso('2026-09-01'),
    } as any);
    const customization = await h.orderService.addCustomization(
      String(order._id),
      {
        product_id: String(product._id),
        cost: 3_000,
        modules: [],
        title: 'Report pack',
        type: 'report',
        purchased_date: istIso('2026-09-01'),
        amc_percentage: 0,
      } as any,
    );
    const service = await h.orderService.addAdditionalService(
      String(order._id),
      {
        product_id: String(product._id),
        name: 'Training',
        date: { start: istIso('2026-11-01'), end: istIso('2026-11-05') },
        cost: 2_000,
        payment_status: 'to_be_created',
        amc_percentage: null,
      } as any,
    );
    expect(await amcTotals(amc)).toEqual([1_005_200, 201_040]); // + 200 / 40, + 3,000 / 600, + 2,000 / 400

    await h.orderService.deleteLicenseById(String(licence._id));
    expect(await amcTotals(amc)).toEqual([1_005_000, 201_000]);
    await h.orderService.deleteCustomizationById(String(customization._id));
    expect(await amcTotals(amc)).toEqual([1_002_000, 200_400]);
    await h.orderService.deleteAdditionalServiceById(String(service._id));

    expect(await amcTotals(amc)).toEqual([1_000_000, 200_000]);
  });

  describe('an order that has no AMC', () => {
    const seedWithoutAmc = async () => {
      const product = await h.fx.product();
      const client = await h.fx.client();
      const order = await h.fx.order(client, { products: [product._id] });
      return { product, order };
    };

    it('a licence or a customization is refused with a server error and is not listed on the order', async () => {
      h.allowErrors(); // the service logs the refusal
      const { product, order } = await seedWithoutAmc();

      await expect(
        h.orderService.addLicense(String(order._id), licenceBody(product) as any),
      ).rejects.toMatchObject({ status: 500 });
      await expect(
        h.orderService.addCustomization(String(order._id), {
          product_id: String(product._id),
          cost: 1_000,
          modules: [],
          title: 'Report pack',
          type: 'report',
          purchased_date: istIso('2026-09-01'),
        } as any),
      ).rejects.toMatchObject({ status: 500 });

      const owner = await h.fx.raw(h.models.order, order._id);
      expect(owner.licenses ?? []).toEqual([]);
      expect(owner.customizations ?? []).toEqual([]);
    });

    it('an additional service is still added and listed on the order: only the AMC roll-up is skipped', async () => {
      const { product, order } = await seedWithoutAmc();

      const service = await h.orderService.addAdditionalService(
        String(order._id),
        {
          product_id: String(product._id),
          name: 'Consulting',
          date: { start: istIso('2026-11-01'), end: istIso('2026-11-05') },
          cost: 1_000,
          payment_status: 'to_be_created',
        } as any,
      );

      const owner = await h.fx.raw(h.models.order, order._id);
      expect(owner.additional_services.map(String)).toEqual([
        String(service._id),
      ]);
    });
  });

  it('deleting a licence or a customization takes its cost back out of the AMC and removes its files', async () => {
    const { product, order, amc } = await seed();
    for (const key of ['k___po.pdf', 'k___inv.pdf', 'k___keep.pdf'])
      fs.writeFileSync(path.join(h.filesDir, key), 'x');
    const licence = await h.orderService.addLicense(
      String(order._id),
      licenceBody(product) as any,
    );
    const customization = await h.orderService.addCustomization(
      String(order._id),
      {
        product_id: String(product._id),
        cost: 80_000,
        modules: [],
        type: 'report',
        purchased_date: istIso('2026-09-01'),
        amc_percentage: 15,
      } as any,
    );
    expect(await amcTotals(amc)).toEqual([1_130_000, 217_000]);

    await h.orderService.deleteLicenseById(String(licence._id));
    await h.orderService.deleteCustomizationById(String(customization._id));

    expect(await amcTotals(amc)).toEqual([1_000_000, 200_000]);
    expect(fs.existsSync(path.join(h.filesDir, 'k___po.pdf'))).toBe(false);
    expect(fs.existsSync(path.join(h.filesDir, 'k___inv.pdf'))).toBe(false);
    expect(fs.existsSync(path.join(h.filesDir, 'k___keep.pdf'))).toBe(true);
    const owner = await h.fx.raw(h.models.order, order._id);
    expect(owner.licenses).toEqual([]);
    expect(owner.customizations).toEqual([]);
  });

  it('deleting an additional service takes only its own cost and AMC amount out of the AMC, unlinks it from the order and removes its files', async () => {
    const { product, order, amc } = await seed();
    for (const key of ['k___svc_po.pdf', 'k___svc_doc.pdf', 'k___keep.pdf'])
      fs.writeFileSync(path.join(h.filesDir, key), 'x');
    const serviceBody = (over: any = {}) => ({
      product_id: String(product._id),
      name: 'On-site training',
      date: { start: istIso('2026-11-01'), end: istIso('2026-11-05') },
      payment_status: 'to_be_created',
      ...over,
    });
    const doomed = await h.orderService.addAdditionalService(
      String(order._id),
      serviceBody({
        cost: 30_000,
        amc_percentage: 10,
        purchase_order_document: 'http://api.test/v1/files/k___svc_po.pdf',
        service_document: 'k___svc_doc.pdf',
      }) as any,
    );
    const kept = await h.orderService.addAdditionalService(
      String(order._id),
      serviceBody({ name: 'Hosting', cost: 20_000, amc_percentage: 5 }) as any,
    );
    expect(await amcTotals(amc)).toEqual([1_050_000, 204_000]); // + 30,000 / 3,000 and 20,000 / 1,000

    await h.orderService.deleteAdditionalServiceById(String(doomed._id));

    expect(await amcTotals(amc)).toEqual([1_020_000, 201_000]); // only the deleted service's share is gone
    expect(await h.fx.raw(h.models.additionalService, doomed._id)).toBeNull();
    expect(await h.fx.raw(h.models.additionalService, kept._id)).not.toBeNull();
    const owner = await h.fx.raw(h.models.order, order._id);
    expect(owner.additional_services.map(String)).toEqual([String(kept._id)]);
    expect(fs.existsSync(path.join(h.filesDir, 'k___svc_po.pdf'))).toBe(false);
    expect(fs.existsSync(path.join(h.filesDir, 'k___svc_doc.pdf'))).toBe(false);
    expect(fs.existsSync(path.join(h.filesDir, 'k___keep.pdf'))).toBe(true);
  });
});
