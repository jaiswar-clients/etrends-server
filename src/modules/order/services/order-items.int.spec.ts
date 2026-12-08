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
