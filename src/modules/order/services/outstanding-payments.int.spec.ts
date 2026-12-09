import { HttpException } from '@nestjs/common';
import { useHarness } from '@test/support/harness';
import { ist, istIso } from '@test/support/dates';

/**
 * Outstanding Payments (GET /orders/pending-payments). Shapes as in production:
 * Order.client_id is a STRING (one order below uses an ObjectId, as a few old
 * rows do), order payment terms carry ISO-string invoice dates, licences and
 * customizations point at their order by a STRING id, AMC.client_id is an ObjectId.
 *
 * Default = invoice rows only. With the data below that is 515,000:
 *   Alpha O-A1 200,000 | Alpha O-A3 (ObjectId client_id) 10,000 | Alpha O-A2 stage 1 80,000 (inactive 1 Aug, invoiced 15 Jul)
 *   Beta  O-B1 120,000 | customization advance 45,000 | licence 20,000 | AMC period 40,000
 */
describe('Outstanding Payments (OrderService.getPendingPayments)', () => {
  const h = useHarness();

  const seed = async () => {
    const lars = await h.fx.product({
      name: 'Laser Audit',
      short_name: 'LARS',
    });
    const licm = await h.fx.product({
      name: 'Licence Manager',
      short_name: 'LICM',
    });
    const alpha = await h.fx.client({ name: 'Alpha Pharma' });
    const beta = await h.fx.client({ name: 'Beta Logistics' });
    const { fx } = h;

    const a1 = await fx.order(alpha, {
      products: [lars._id],
      purchased_date: ist('2026-05-02'),
      purchase_order_number: 'PO-A1',
      payment_terms: [
        fx.orderTerm('25% advance', 200_000, 'invoice', '2026-05-10', {
          invoice_number: 'INV-1',
        }),
        fx.orderTerm('Delivery', 100_000, 'paid', '2026-05-20'),
        fx.orderTerm('Go-live', 150_000, 'to_be_created'),
        fx.orderTerm('Support start', 50_000, 'proforma'),
        fx.orderTerm('Legacy balance', 25_000, 'pending'),
      ],
    });
    const b1 = await fx.order(beta, {
      products: [licm._id],
      purchased_date: ist('2026-06-01'),
      payment_terms: [
        fx.orderTerm('Advance', 120_000, 'invoice', '2026-06-10'),
      ],
    });
    const a2 = await fx.order(alpha, {
      products: [lars._id],
      purchased_date: ist('2026-01-15'),
      status: 'inactive',
      status_logs: [
        { from: 'active', to: 'inactive', date: ist('2026-08-01') },
      ],
      payment_terms: [
        fx.orderTerm('Stage 1', 80_000, 'invoice', '2026-07-15'),
        fx.orderTerm('Stage 2', 60_000, 'invoice', '2026-09-01'),
      ],
    });
    // inactive with no date on record (legacy): inactive from the beginning
    const legacy = await fx.order(alpha, {
      products: [lars._id],
      status: 'inactive',
      payment_terms: [
        fx.orderTerm('Old invoice', 40_000, 'invoice', '2026-03-01'),
      ],
    });
    // an old row whose client_id is an ObjectId, not a string
    const a3 = await fx.order(alpha, {
      products: [lars._id],
      client_id: alpha._id,
      purchased_date: ist('2026-06-05'),
      payment_terms: [fx.orderTerm('Advance', 10_000, 'invoice', '2026-06-06')],
    });

    const custom = await fx.customization(a1, {
      cost: 90_000,
      purchased_date: ist('2026-05-15'),
      payment_status: 'invoice',
      payment_terms: [
        fx.itemTerm('Advance', 45_000, 'invoice', '2026-05-25'),
        fx.itemTerm('Balance', 45_000, 'to_be_created'),
      ],
    });
    const licence = await fx.license(b1, {
      rate: { amount: 5_000, percentage: 0 },
      total_license: 4,
      purchase_date: ist('2026-06-12'),
      payment_status: 'invoice',
      invoice_date: ist('2026-06-20'),
    });
    const amc = await fx.amc(alpha, a1, [
      fx.amcPayment('2026-05-01', '2027-05-01', 'invoice', 40_000, {
        invoice_date: ist('2026-05-28'),
      }),
      fx.amcPayment('2027-05-01', '2028-05-01', 'to_be_created', 40_000),
    ]);
    return { alpha, beta, a1, b1, a2, legacy, a3, custom, licence, amc };
  };
  let w: Awaited<ReturnType<typeof seed>>;
  beforeEach(async () => {
    w = await seed();
  });

  const list = async (filters: any = {}, page = 1, limit = 50) =>
    (await h.orderService.getPendingPayments(page, limit, filters)).data;
  const amounts = (rows: any[]) => rows.map((r) => r.amount);

  it('lists invoiced rows only by default: 515,000 over orders, a customization, a licence and an AMC period', async () => {
    const { data, total_amount } = await list();

    expect(data).toHaveLength(7);
    expect(new Set(data.map((r: any) => r.status))).toEqual(
      new Set(['invoice']),
    );
    expect(total_amount).toMatchObject({
      total: 515_000,
      new_order: 410_000,
      customization: 45_000,
      auditor_licence: 20_000,
      amc: 40_000,
      invoice: 515_000,
      paid: 0,
    });
  });

  it('shows the real invoice date, the client name and the product short name, newest invoice first', async () => {
    const { data } = await list();

    // sorted by invoice date, newest first
    expect(amounts(data)).toEqual([
      80_000, 20_000, 120_000, 10_000, 40_000, 45_000, 200_000,
    ]);
    expect(data[data.length - 1]).toMatchObject({
      type: 'new_order',
      type_sub: 'payment_term',
      client_name: 'Alpha Pharma',
      client_id: String(w.alpha._id),
      product_names: ['LARS'],
      purchase_order_number: 'PO-A1',
      amount: 200_000,
      status: 'invoice',
      invoice_number: 'INV-1',
      invoice_date: istIso('2026-05-10'),
      row_date: istIso('2026-05-10'),
    });
    // an AMC row shows its invoice date, but is placed by the day the period starts
    expect(data.find((r: any) => r.type === 'amc')).toMatchObject({
      client_name: 'Alpha Pharma',
      product_names: ['LARS'],
      amount: 40_000,
      status: 'invoice',
      invoice_date: istIso('2026-05-28'),
      row_date: istIso('2026-05-01'),
    });
  });

  it('a client filter finds the orders of a client whose client_id is stored as a string (and as an ObjectId)', async () => {
    // Past bug: the filter matched zero orders because Mongoose does not cast Order.client_id
    const { data, total_amount } = await list({
      clientId: String(w.alpha._id),
    });

    expect(total_amount.total).toBe(375_000); // 200,000 + 80,000 + 10,000 (ObjectId row) + 45,000 + 40,000
    expect(new Set(data.map((r: any) => r.client_name))).toEqual(
      new Set(['Alpha Pharma']),
    );
    expect(data.some((r: any) => r.order_id === String(w.a3._id))).toBe(true);
    expect(data.some((r: any) => r.order_id === String(w.b1._id))).toBe(false);
  });

  it('a client or product filter keeps the standalone items of that client or product only', async () => {
    const beta = await list({ clientId: String(w.beta._id) });
    expect(beta.total_amount.total).toBe(120_000 + 20_000);
    expect(beta.data.map((r: any) => r.type).sort()).toEqual([
      'auditor_licence',
      'new_order',
    ]);

    const byProduct = await list({ productId: 'LICM' }); // short name of Beta's product
    expect(byProduct.total_amount.total).toBe(140_000);
  });

  it('the status filter returns the other statuses; legacy "pending" is to be created', async () => {
    const paid = await list({ status: 'paid' });
    expect(amounts(paid.data)).toEqual([100_000]);

    const toBeCreated = await list({ status: 'to_be_created' });
    // 150,000 go-live + 25,000 legacy 'pending' + 45,000 customization balance + 40,000 next AMC period
    expect(toBeCreated.total_amount.total).toBe(260_000);
    expect(toBeCreated.data.map((r: any) => r.status)).toEqual(
      Array(4).fill('to_be_created'),
    );
    const goLive = toBeCreated.data.find((r: any) => r.amount === 150_000);
    expect(goLive).toMatchObject({
      type_sub: 'po_balance',
      invoice_date: null, // a PO date is never shown as an invoice date
      row_date: istIso('2026-05-02'), // it only places the row in a date range
    });

    expect((await list({ status: 'pending' })).total_amount.total).toBe(
      260_000,
    );
    expect(
      (await list({ status: 'to_be_created,proforma' })).total_amount.total,
    ).toBe(310_000);
  });

  it('rows dated before the inactive date of an order stay outstanding, later and undated ones go', async () => {
    const { data } = await list();
    const orderIds = data.map((r: any) => r.order_id);
    expect(orderIds).toContain(String(w.a2._id)); // stage 1, invoiced 15 Jul, inactive from 1 Aug
    expect(
      amounts(data.filter((r: any) => r.order_id === String(w.a2._id))),
    ).toEqual([80_000]); // stage 2 (1 Sep) is dropped
    expect(orderIds).not.toContain(String(w.legacy._id)); // inactive with no date on record
  });

  it('rows dated on or after the Inactive Date of the client go, earlier ones stay', async () => {
    await h.models.client.updateOne(
      { _id: w.alpha._id },
      { $set: { inactive_date: ist('2026-06-01') } },
    );
    const { data, total_amount } = await list();
    // Alpha keeps 200,000 (10 May), 45,000 (25 May) and the AMC period (1 May); Beta is untouched
    expect(total_amount.total).toBe(
      200_000 + 45_000 + 40_000 + 120_000 + 20_000,
    );
    expect(data.some((r: any) => r.order_id === String(w.a3._id))).toBe(false);
  });

  it('the Inactive Date of the client also removes its customization and AMC rows dated on or after it', async () => {
    await h.models.client.updateOne(
      { _id: w.alpha._id },
      { $set: { inactive_date: ist('2026-04-15') } },
    );
    const { data, total_amount } = await list();
    // Every Alpha row is dated after 15 April: the orders (10 May, 6 Jun, 15 Jul),
    // the customization advance (25 May) and the AMC period (1 May). Beta is untouched.
    expect(total_amount).toMatchObject({
      total: 120_000 + 20_000,
      new_order: 120_000,
      customization: 0,
      auditor_licence: 20_000,
      amc: 0,
    });
    expect(new Set(data.map((r: any) => r.client_name))).toEqual(
      new Set(['Beta Logistics']),
    );
  });

  it('a date range is placed on the invoice date of a new-order row, not on the PO date of the order', async () => {
    // Alpha O-A1: ordered (PO) on 2 May, "25% advance" invoiced on 10 May
    const { data, total_amount } = await list({
      startDate: ist('2026-05-05'),
      endDate: ist('2026-05-12'),
    });
    expect(amounts(data)).toEqual([200_000]);
    expect(total_amount.total).toBe(200_000);
    expect(data[0]).toMatchObject({
      type: 'new_order',
      invoice_number: 'INV-1',
      invoice_date: istIso('2026-05-10'),
      row_date: istIso('2026-05-10'),
    });
  });

  it('a date range is applied to the invoice date, with the PO date for undated rows; types can be narrowed', async () => {
    const june = await list({
      startDate: ist('2026-06-01'),
      endDate: ist('2026-06-30'),
    });
    expect(amounts(june.data).sort((a, b) => a - b)).toEqual([
      10_000, 20_000, 120_000,
    ]);

    expect((await list({ type: 'amc' })).total_amount.total).toBe(40_000);
    expect(
      (await list({ type: 'customization,auditor_licence' })).total_amount
        .total,
    ).toBe(65_000);
  });

  it('pages the rows but totals every row', async () => {
    const page2 = await h.orderService.getPendingPayments(2, 3, {});
    expect(page2.data.pagination).toEqual({
      total: 7,
      page: 2,
      limit: 3,
      pages: 3,
      hasNextPage: true,
      hasPreviousPage: true,
    });
    expect(amounts(page2.data.data)).toEqual([10_000, 40_000, 45_000]);
    expect(page2.data.total_amount.total).toBe(515_000);
  });

  it('rejects unknown statuses, types and client ids with a 400', async () => {
    h.allowErrors();
    for (const bad of [
      { status: 'bogus' },
      { type: 'bogus' },
      { clientId: 'not-an-id' },
    ]) {
      await expect(
        h.orderService.getPendingPayments(1, 10, bad),
      ).rejects.toBeInstanceOf(HttpException);
      await expect(
        h.orderService.getPendingPayments(1, 10, bad),
      ).rejects.toMatchObject({ status: 400 });
    }
  });
});
