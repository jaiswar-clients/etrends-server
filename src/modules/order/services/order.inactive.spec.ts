import { Types } from 'mongoose';
import { HttpException } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { OrderService } from './order.service';
import { AMC_FILTER } from '@/common/types/enums/order.enum';
import { orderActiveBeforeFilter } from '../utils/inactive-rule';

const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
const build = (models: Record<string, any>) =>
  new (OrderService as any)(
    models.order ?? {},
    models.license ?? {},
    models.customization ?? {},
    models.product ?? {},
    models.client ?? {},
    models.additionalService ?? {},
    models.amc ?? {},
    {},
    logger,
    { get: (x: string) => x },
    {},
  ) as OrderService;

const payment = (from: string, status: string, amount: number) => ({
  _id: new Types.ObjectId(),
  from_date: new Date(from),
  to_date: new Date(from),
  status,
  amc_rate_amount: amount,
});

/** Populated AMC document as loadAllAMC reads it. */
const amcDoc = (client: any, order: any, payments: any[]) => {
  const doc: any = {
    _id: new Types.ObjectId(),
    client_id: client,
    order_id: order,
    payments,
  };
  doc.toObject = () => ({ ...doc, payments: payments.map((p) => ({ ...p })) });
  return doc;
};

describe('OrderService inactive date rule: AMC list', () => {
  const acme = { _id: new Types.ObjectId(), name: 'Acme' };
  const inactiveOrder = {
    _id: new Types.ObjectId(),
    status: 'inactive',
    status_logs: [{ to: 'inactive', date: new Date('2023-09-15') }],
  };
  const payments = [
    payment('2023-05-01', 'paid', 1000),
    payment('2023-10-01', 'paid', 2000),
  ];

  const list = async (
    amcs: any[],
    options: { startDate?: string; endDate?: string } = {},
  ) => {
    const orderModel = {
      find: jest.fn(() => ({ distinct: () => Promise.resolve(['o1']) })),
    };
    const amcModel = {
      find: jest.fn(() => ({
        sort: () => ({ populate: () => Promise.resolve(amcs) }),
      })),
    };
    const service = build({ order: orderModel, amc: amcModel });
    return service.loadAllAMC(1, 10, [AMC_FILTER.PAID], options);
  };

  it('lists the payments dated before the order inactive date for the earlier year', async () => {
    const res = await list([amcDoc(acme, inactiveOrder, payments)], {
      startDate: '2023-04-01',
      endDate: '2024-03-31',
    });

    expect(res.data.pagination.total).toBe(1);
    expect(res.data.total_amount.total).toBe(1000);
  });

  it('does not list an AMC for a year that starts after the inactive date', async () => {
    const res = await list([amcDoc(acme, inactiveOrder, payments)], {
      startDate: '2024-04-01',
      endDate: '2025-03-31',
    });

    expect(res.data.pagination.total).toBe(0);
  });

  it('stops listing payments after the client Inactive Date', async () => {
    const client = { ...acme, inactive_date: new Date('2023-08-01') };
    const res = await list(
      [
        amcDoc(
          client,
          { _id: new Types.ObjectId(), status: 'active' },
          payments,
        ),
      ],
      { startDate: '2023-04-01', endDate: '2024-03-31' },
    );

    expect(res.data.total_amount.total).toBe(1000);
  });

  it('returns only the payments the totals counted, so last_payment is never a later one', async () => {
    const res = await list([amcDoc(acme, inactiveOrder, payments)], {
      startDate: '2023-04-01',
      endDate: '2024-03-31',
    });

    const row = res.data.data[0];
    expect(row.payments.map((p: any) => p.amc_rate_amount)).toEqual([1000]);
    expect(row.last_payment.amc_rate_amount).toBe(1000);
  });

  it('trims the returned payments at the client Inactive Date too', async () => {
    const client = { ...acme, inactive_date: new Date('2023-08-01') };
    const res = await list(
      [
        amcDoc(
          client,
          { _id: new Types.ObjectId(), status: 'active' },
          payments,
        ),
      ],
      { startDate: '2023-04-01', endDate: '2024-03-31' },
    );

    const row = res.data.data[0];
    expect(row.payments.map((p: any) => p.amc_rate_amount)).toEqual([1000]);
    expect(row.last_payment.amc_rate_amount).toBe(1000);
  });

  it('leaves the payments of an order that is not inactive untouched', async () => {
    const res = await list(
      [amcDoc(acme, { _id: new Types.ObjectId(), status: 'active' }, payments)],
      { startDate: '2023-04-01', endDate: '2024-03-31' },
    );

    expect(res.data.data[0].payments).toHaveLength(2);
  });

  it('excludes an order that is inactive with no date on record, with or without a date range', async () => {
    const undated = { _id: new Types.ObjectId(), status: 'inactive' };

    const inRange = await list([amcDoc(acme, undated, payments)], {
      startDate: '2023-04-01',
      endDate: '2024-03-31',
    });
    const allYears = await list([amcDoc(acme, undated, payments)]);

    expect(inRange.data.pagination.total).toBe(0);
    expect(inRange.data.total_amount.total).toBe(0);
    expect(allYears.data.pagination.total).toBe(0);
    expect(allYears.data.total_amount.total).toBe(0);
  });

  it('queries every existing order, not only those with status active', async () => {
    const orderModel = {
      find: jest.fn(() => ({ distinct: () => Promise.resolve([]) })),
    };
    const amcModel = {
      find: jest.fn(() => ({
        sort: () => ({ populate: () => Promise.resolve([]) }),
      })),
    };
    await build({ order: orderModel, amc: amcModel }).loadAllAMC(1, 10, [
      AMC_FILTER.PAID,
    ]);

    expect(orderModel.find).toHaveBeenCalledWith({});
  });
});

describe('OrderService inactive date rule: AMC export', () => {
  it('exports only the payments dated before the order inactive date', async () => {
    const acme = { _id: new Types.ObjectId(), name: 'Acme' };
    const inactiveOrder = {
      _id: new Types.ObjectId(),
      status: 'inactive',
      cancelled_at: new Date('2023-09-15'),
      purchased_date: new Date('2022-04-01'),
    };
    const doc = amcDoc(acme, inactiveOrder, [
      payment('2023-05-01', 'paid', 1000),
      payment('2023-10-01', 'paid', 2000),
    ]);
    const orderModel = {
      find: jest.fn(() => ({ distinct: () => Promise.resolve(['o1']) })),
    };
    const populate = jest.fn(() => Promise.resolve([doc]));
    const amcModel = {
      find: jest.fn(() => ({ sort: () => ({ populate }) })),
    };
    const service = build({ order: orderModel, amc: amcModel });

    const buffer = await service.exportAmcToExcel([AMC_FILTER.PAID], {
      startDate: '2023-04-01',
      endDate: '2024-03-31',
    });

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const rows: any[][] = [];
    workbook.worksheets[0].eachRow((row: any) => rows.push(row.values));
    const dataRows = rows.filter((values) => values[1] === 'Acme');
    expect(dataRows).toHaveLength(1);
    expect(dataRows[0]).toContain(1000);
    // Purchase Date column (3rd) is filled from the order's purchased_date
    expect(dataRows[0][3]).toEqual(new Date('2022-04-01'));
    // ...which the populate has to select (the schema field is purchased_date)
    const orderPopulate = (populate.mock.calls[0] as any[])[0].find(
      (p: any) => p.path === 'order_id',
    );
    expect(orderPopulate.select.split(' ')).toContain('purchased_date');
    expect(orderPopulate.select.split(' ')).not.toContain('purchase_date');
  });
});

describe('OrderService inactive date rule: outstanding payments', () => {
  const acme = { _id: new Types.ObjectId(), name: 'Acme' };
  const inactiveLog = [{ to: 'inactive', date: new Date('2023-09-15') }];
  const term = (invoiceDate: string, amount: number) => ({
    name: 'Term',
    status: 'invoice',
    invoice_date: invoiceDate, // stored as an ISO string
    calculated_amount: amount,
  });
  const orderOf = (client: any, extra: Record<string, unknown>) => ({
    _id: new Types.ObjectId(),
    client_id: client,
    products: [],
    purchased_date: new Date('2023-04-01'),
    status: 'active',
    payment_terms: [],
    ...extra,
  });

  const setup = (data: {
    orders?: any[];
    customizations?: any[];
    licenses?: any[];
    amcs?: any[];
    /** clients that have an Inactive Date, as loadClientInactiveDates reads them */
    clients?: any[];
  }) => {
    const orderModel = {
      find: jest.fn(() => ({
        distinct: () => Promise.resolve([]),
        sort: () => ({
          populate: () => ({ lean: () => Promise.resolve(data.orders ?? []) }),
        }),
      })),
    };
    const itemModel = (items: any[]) => ({
      find: jest.fn(() => ({
        populate: () => ({ lean: () => Promise.resolve(items) }),
      })),
    });
    const amcModel = itemModel(data.amcs ?? []);
    const clientModel = {
      find: jest.fn(() => ({
        lean: () => Promise.resolve(data.clients ?? []),
      })),
    };
    const service = build({
      order: orderModel,
      customization: itemModel(data.customizations ?? []),
      license: itemModel(data.licenses ?? []),
      amc: amcModel,
      client: clientModel,
    });
    return { service, orderModel, amcModel };
  };
  const run = async (data: Parameters<typeof setup>[0], filters: any = {}) => {
    const { service } = setup(data);
    const res = await service.getPendingPayments(1, 50, filters);
    return res.data.data.map((row: any) => [row.type, row.amount]);
  };

  it('keeps invoices dated before the order inactive date outstanding', async () => {
    const rows = await run({
      orders: [
        orderOf(acme, {
          status: 'inactive',
          status_logs: inactiveLog,
          payment_terms: [
            term('2023-06-10T00:00:00.000Z', 1000),
            term('2023-11-10T00:00:00.000Z', 2000),
          ],
        }),
      ],
    });

    expect(rows).toEqual([['new_order', 1000]]);
  });

  const clientInactiveFrom = (date: string) => [
    { _id: acme._id, inactive_date: new Date(date) },
  ];

  it('drops invoices dated on or after the client Inactive Date', async () => {
    const rows = await run({
      orders: [
        orderOf(acme, {
          payment_terms: [
            term('2023-06-10T00:00:00.000Z', 500),
            term('2023-09-10T00:00:00.000Z', 700),
          ],
        }),
      ],
      clients: clientInactiveFrom('2023-08-01'),
    });

    expect(rows).toEqual([['new_order', 500]]);
  });

  it('finds the client Inactive Date even when client_id is a bare id string (not populated)', async () => {
    const rows = await run({
      orders: [
        orderOf(String(acme._id), {
          payment_terms: [
            term('2023-06-10T00:00:00.000Z', 500),
            term('2023-09-10T00:00:00.000Z', 700),
          ],
        }),
      ],
      clients: clientInactiveFrom('2023-08-01'),
    });

    expect(rows).toEqual([['new_order', 500]]);
  });

  describe('standalone licences of an active order', () => {
    const activeOrder = {
      _id: new Types.ObjectId(),
      client_id: acme._id,
      products: [],
      status: 'active',
    };
    const licence = {
      _id: new Types.ObjectId(),
      order_id: activeOrder,
      product_id: null,
      rate: { amount: 100 },
      total_license: 10, // base 1000
      payment_terms: [
        {
          status: 'invoice',
          invoice_date: new Date('2023-05-05'),
          percentage_from_base_cost: 50,
        },
        {
          status: 'invoice',
          invoice_date: new Date('2023-12-05'),
          percentage_from_base_cost: 50,
        },
      ],
    };

    it('drops the term dated on or after the client Inactive Date and keeps the earlier one', async () => {
      const rows = await run({
        orders: [orderOf(acme, { ...activeOrder })],
        licenses: [licence],
        clients: clientInactiveFrom('2023-08-01'),
      });

      expect(rows).toEqual([['auditor_licence', 500]]);
    });

    it('applies the client date although the order is not among the fetched orders', async () => {
      const rows = await run({
        orders: [],
        licenses: [licence],
        clients: clientInactiveFrom('2023-08-01'),
      });

      expect(rows).toEqual([['auditor_licence', 500]]);
    });

    it('keeps both terms when the client has no Inactive Date', async () => {
      const rows = await run({
        orders: [orderOf(acme, { ...activeOrder })],
        licenses: [licence],
      });

      expect(rows).toEqual([
        ['auditor_licence', 500],
        ['auditor_licence', 500],
      ]);
    });
  });

  describe('client filter', () => {
    const id = acme._id.toString();
    const bothForms = { $in: [id, new Types.ObjectId(id)] };

    it('matches orders and AMCs by the client id in both forms (orders store it as a string)', async () => {
      const { service, orderModel, amcModel } = setup({});

      await service.getPendingPayments(1, 50, { clientId: id });

      expect(orderModel.find).toHaveBeenCalledWith({ client_id: bothForms });
      expect(amcModel.find).toHaveBeenCalledWith(
        expect.objectContaining({ client_id: bothForms }),
      );
    });

    it('keeps only the standalone items of that client', async () => {
      const other = new Types.ObjectId();
      const itemOf = (clientId: Types.ObjectId | string) => ({
        _id: new Types.ObjectId(),
        order_id: {
          _id: new Types.ObjectId(),
          client_id: clientId,
          status: 'active',
        },
        product_id: null,
        cost: 100,
        payment_status: 'invoice',
        invoice_date: new Date('2023-05-05'),
      });
      const rows = await run(
        {
          customizations: [itemOf(acme._id), itemOf(id), itemOf(other)],
        },
        { clientId: id },
      );

      expect(rows).toEqual([
        ['customization', 100],
        ['customization', 100],
      ]);
    });

    it('rejects an invalid client id with 400 before querying', async () => {
      const { service, orderModel } = setup({});

      const error: any = await service
        .getPendingPayments(1, 50, { clientId: 'not-an-id' })
        .catch((e) => e);

      expect(error).toBeInstanceOf(HttpException);
      expect(error.getStatus()).toBe(400);
      expect(error.message).toBe('Invalid client id');
      expect(orderModel.find).not.toHaveBeenCalled();
    });
  });

  it('excludes an order that is inactive with no date on record: terms, customizations and AMC payments', async () => {
    const undated = {
      _id: new Types.ObjectId(),
      client_id: acme._id,
      products: [],
      status: 'inactive', // no status_logs entry, no cancelled_at
    };
    const rows = await run({
      orders: [
        orderOf(acme, {
          ...undated,
          payment_terms: [term('2023-06-10T00:00:00.000Z', 1000)],
        }),
      ],
      customizations: [
        {
          _id: new Types.ObjectId(),
          order_id: undated,
          product_id: null,
          cost: 900,
          payment_status: 'invoice',
          invoice_date: new Date('2023-05-05'),
        },
      ],
      amcs: [
        {
          _id: new Types.ObjectId(),
          client_id: acme,
          order_id: undated,
          products: [],
          payments: [payment('2023-05-01', 'invoice', 300)],
        },
      ],
    });

    expect(rows).toEqual([]);
  });

  it('applies the rule to AMC payments and to customizations of an inactive order', async () => {
    const inactiveOrder = {
      _id: new Types.ObjectId(),
      client_id: acme._id,
      products: [],
      status: 'inactive',
      status_logs: inactiveLog,
    };
    const rows = await run({
      orders: [orderOf(acme, { ...inactiveOrder })],
      customizations: [
        {
          _id: new Types.ObjectId(),
          order_id: inactiveOrder,
          product_id: null,
          cost: 900,
          payment_terms: [
            {
              status: 'invoice',
              invoice_date: new Date('2023-05-05'),
              percentage_from_base_cost: 50,
            },
            {
              status: 'invoice',
              invoice_date: new Date('2023-12-05'),
              percentage_from_base_cost: 50,
            },
          ],
        },
      ],
      amcs: [
        {
          _id: new Types.ObjectId(),
          client_id: acme,
          order_id: inactiveOrder,
          products: [],
          payments: [
            payment('2023-05-01', 'invoice', 300),
            payment('2023-10-01', 'invoice', 400),
          ],
        },
      ],
    });

    expect(rows.filter(([type]) => type === 'amc')).toEqual([['amc', 300]]);
    expect(rows.filter(([type]) => type === 'customization')).toHaveLength(1);
  });
});

describe('OrderService inactive date rule: Purchases filter', () => {
  const start = new Date('2026-04-01T00:00:00.000Z');
  const end = new Date('2027-03-31T18:29:59.000Z');
  const ids = {
    purchased: new Types.ObjectId(),
    invoiced: new Types.ObjectId(),
    amcPeriod: new Types.ObjectId(),
    subItem: new Types.ObjectId(),
  };
  const inactiveClient = new Types.ObjectId();

  const raw = (pick: (q: any) => any[]) => ({
    collection: {
      find: jest.fn((q: any) => ({
        project: () => ({ toArray: () => Promise.resolve(pick(q)) }),
      })),
    },
  });
  const setup = () => {
    // order.collection.find is asked twice: purchased_date, then payment terms
    const order = raw((q) =>
      q.purchased_date ? [{ _id: ids.purchased }] : [{ _id: ids.invoiced }],
    );
    const customization = raw(() => [{ order_id: String(ids.subItem) }]);
    const empty = raw(() => []);
    const amc = {
      find: jest.fn(() => ({
        select: () => ({
          lean: () => Promise.resolve([{ order_id: ids.amcPeriod }]),
        }),
      })),
    };
    const client = {
      find: jest.fn(() => ({
        select: () => ({
          lean: () => Promise.resolve([{ _id: inactiveClient }]),
        }),
      })),
    };
    const service = build({
      order,
      customization,
      license: empty,
      additionalService: empty,
      amc,
      client,
    });
    return { service, order, amc, client };
  };
  const filterFor = (service: OrderService, filters: any) =>
    (service as any).buildOrderFilterQuery(filters, 'test');

  it('an FY matches orders purchased, invoiced, with an AMC period or with a sub-item in it', async () => {
    const { service } = setup();

    const { filterQuery } = await filterFor(service, {
      startDate: start,
      endDate: end,
    });

    expect(filterQuery._id.$in.map(String).sort()).toEqual(
      Object.values(ids).map(String).sort(),
    );
  });

  const amcOverlapQuery = {
    $or: [
      { start_date: { $gte: start, $lte: end } },
      {
        payments: {
          $elemMatch: { from_date: { $lte: end }, to_date: { $gte: start } },
        },
      },
    ],
  };

  it('matches an AMC only when one payment period overlaps the FY', async () => {
    const { service, amc } = setup();

    await filterFor(service, { startDate: start, endDate: end });

    expect(amc.find).toHaveBeenCalledWith(amcOverlapQuery);
  });

  it('matches a payment term invoiced in the FY by its stored ISO string (or a Date)', async () => {
    const { service, order } = setup();

    await filterFor(service, { startDate: start, endDate: end });

    expect(order.collection.find).toHaveBeenCalledWith({
      $or: [
        {
          payment_terms: {
            $elemMatch: {
              invoice_date: {
                $gte: start.toISOString(),
                $lte: end.toISOString(),
              },
            },
          },
        },
        {
          payment_terms: {
            $elemMatch: { invoice_date: { $gte: start, $lte: end } },
          },
        },
      ],
    });
  });

  it('the AMC type uses the same overlap rule', async () => {
    const { service, amc } = setup();

    const { filterQuery } = await filterFor(service, {
      startDate: start,
      endDate: end,
      types: 'amc',
    });

    expect(amc.find).toHaveBeenCalledWith(amcOverlapQuery);
    expect(filterQuery.$or).toEqual([{ _id: { $in: [ids.amcPeriod] } }]);
  });

  it('hides orders and clients that went inactive before the FY starts', async () => {
    const { service } = setup();

    const { filterQuery } = await filterFor(service, {
      startDate: start,
      endDate: end,
    });

    expect(filterQuery.$and).toEqual([
      orderActiveBeforeFilter(start),
      { client_id: { $nin: [String(inactiveClient), inactiveClient] } },
    ]);
  });

  it('an open range (end date only) matches by the upper bound alone and hides nothing', async () => {
    const { service, order, amc, client } = setup();

    const { filterQuery } = await filterFor(service, { endDate: end });

    expect(order.collection.find).toHaveBeenCalledWith({
      purchased_date: { $lte: end },
    });
    expect(order.collection.find).toHaveBeenCalledWith({
      $or: [
        {
          payment_terms: {
            $elemMatch: { invoice_date: { $lte: end.toISOString() } },
          },
        },
        { payment_terms: { $elemMatch: { invoice_date: { $lte: end } } } },
      ],
    });
    expect(amc.find).toHaveBeenCalledWith({
      $or: [
        { start_date: { $lte: end } },
        { payments: { $elemMatch: { from_date: { $lte: end } } } },
      ],
    });
    expect(filterQuery._id.$in.map(String).sort()).toEqual(
      Object.values(ids).map(String).sort(),
    );
    // no start date: nothing went inactive "before the range starts"
    expect(filterQuery.$and).toBeUndefined();
    expect(client.find).not.toHaveBeenCalled();
  });

  it('the AMC type without a date range filters by having an AMC, with no payment period match', async () => {
    const { service, amc, order } = setup();

    const { filterQuery } = await filterFor(service, { types: 'amc' });

    expect(amc.find).not.toHaveBeenCalled();
    expect(order.collection.find).not.toHaveBeenCalled();
    expect(filterQuery.$or).toEqual([{ amc_id: { $exists: true, $ne: null } }]);
    expect(JSON.stringify(filterQuery)).not.toContain('$elemMatch');
    expect(filterQuery._id).toBeUndefined();
    expect(filterQuery.$and).toBeUndefined();
  });

  it('applies no inactive filter to All Years, or when cancelled orders are requested', async () => {
    const { service } = setup();

    const allYears = await filterFor(service, {});
    const withCancelled = await filterFor(service, {
      startDate: start,
      endDate: end,
      includeCancelled: true,
    });

    expect(allYears.filterQuery.$and).toBeUndefined();
    expect(withCancelled.filterQuery.$and).toBeUndefined();
  });
});
