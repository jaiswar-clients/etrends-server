// server/src/modules/client/services/client.inactive.spec.ts
import { Types } from 'mongoose';
import { ClientService } from './client.service';

const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

// find().select().populate().sort().skip().limit().lean() -> data
const chain = (data: any) => {
  const c: any = {};
  for (const method of ['select', 'populate', 'sort', 'skip', 'limit']) {
    c[method] = jest.fn(() => c);
  }
  c.lean = () => Promise.resolve(data);
  c.distinct = () => Promise.resolve(data);
  c.then = (resolve: any, reject: any) => Promise.resolve(data).then(resolve, reject);
  return c;
};

const build = (models: Record<string, any>) =>
  new (ClientService as any)(
    models.client ?? {},
    models.order ?? {},
    models.product ?? {},
    models.amc ?? {},
    models.reminder ?? {},
    models.license ?? {},
    logger,
  ) as ClientService;

const oid = () => new Types.ObjectId();
const d = (iso: string) => new Date(iso);

describe('ClientService.getInactiveClientIds (item #15)', () => {
  const [c1, c2, c3, c4, c5, c6] = [oid(), oid(), oid(), oid(), oid(), oid()];
  const now = d('2026-12-08T00:00:00.000Z');
  const inactiveOrder = (client: Types.ObjectId, since = '2025-03-31') => ({
    _id: oid(),
    client_id: String(client), // orders store client_id as a string
    status: 'inactive',
    status_logs: [{ to: 'inactive', date: d(since) }],
  });

  const service = build({
    client: {
      find: jest.fn(() =>
        chain([{ _id: c1, inactive_date: d('2026-03-31') }, { _id: c3 }]),
      ),
    },
    order: {
      find: jest.fn(() =>
        chain([
          { _id: oid(), client_id: String(c1), status: 'active' }, // Inactive Date wins
          inactiveOrder(c2), // every order inactive
          inactiveOrder(c4),
          { _id: oid(), client_id: c4, status: 'active' }, // one active order is enough
          { _id: oid(), client_id: String(c5) }, // legacy order without a status
          inactiveOrder(c6, '2027-01-31'), // inactive from a future date: still active today
        ]),
      ),
    },
  });

  it('is inactive: Inactive Date reached, or orders exist and all are inactive today', async () => {
    const inactive = await service.getInactiveClientIds(now);

    expect([...inactive].sort()).toEqual([String(c1), String(c2)].sort());
  });

  it('keeps clients without orders, with a status-less order or with any active order active', async () => {
    const inactive = await service.getInactiveClientIds(now);

    for (const active of [c3, c4, c5, c6]) {
      expect(inactive.has(String(active))).toBe(false);
    }
  });
});

describe('ClientService.getAllClients status filter', () => {
  const [c1, c2] = [oid(), oid()];
  const countDocuments = jest.fn().mockResolvedValue(0);
  const service = build({ client: { countDocuments } });
  jest.spyOn(service, 'getInactiveClientIds').mockResolvedValue(
    new Set([String(c1), String(c2)]),
  );

  const filterOf = async (status: string) => {
    countDocuments.mockClear();
    await service.getAllClients(1, 10, false, { status });
    return countDocuments.mock.calls[0][0];
  };

  it('active excludes the inactive clients, inactive lists them', async () => {
    expect((await filterOf('active'))._id).toEqual({ $nin: [c1, c2] });
    expect((await filterOf('inactive'))._id).toEqual({ $in: [c1, c2] });
  });

  it('both statuses, or none, add no status condition', async () => {
    expect((await filterOf('active,inactive'))._id).toBeUndefined();
    expect((await filterOf(''))._id).toBeUndefined();
  });
});

describe('ClientService.getClientStats', () => {
  it('counts active as listed clients that are not inactive today', async () => {
    const [a, b, c] = [oid(), oid(), oid()];
    const service = build({});
    jest.spyOn(service, 'getAllClients').mockResolvedValue({
      clients: [{ _id: a }, { _id: b }, { _id: c }],
    });
    jest.spyOn(service, 'getInactiveClientIds').mockResolvedValue(new Set([String(b)]));

    expect(await service.getClientStats({})).toEqual({ active: 2, inactive: 1, total: 3 });
  });
});

describe('ClientService.getClientIdsInFY (items #9 / #17)', () => {
  const [a, b, c, dd, e, f, g] = [oid(), oid(), oid(), oid(), oid(), oid(), oid()];
  const term = (invoiceDate: string) => ({ invoice_date: invoiceDate, status: 'invoice' });
  const order = (client: Types.ObjectId, purchased: string, extra: any = {}) => ({
    _id: oid(),
    client_id: String(client),
    status: 'active',
    purchased_date: d(purchased),
    payment_terms: [],
    ...extra,
  });
  const inactiveOrder = {
    status: 'inactive',
    status_logs: [{ to: 'inactive', date: d('2025-06-01') }],
  };
  const amcOf = (client: Types.ObjectId, orderRef: any, from: string, to: string) => ({
    _id: oid(),
    client_id: client,
    order_id: orderRef,
    payments: [{ from_date: d(from), to_date: d(to) }],
  });

  const service = build({
    client: {
      find: jest.fn(() =>
        chain([
          { _id: f, inactive_date: d('2026-06-01') },
          { _id: g, inactive_date: d('2026-06-01') },
        ]),
      ),
    },
    order: {
      find: jest.fn(() =>
        chain([
          // A: an old client invoiced in the FY (invoice_date is an ISO string)
          order(a, '2015-03-16', { payment_terms: [term('2026-05-10T00:00:00.000Z')] }),
          // B: purchased in the FY
          order(b, '2026-06-01'),
          // D: nothing in the FY
          order(dd, '2020-05-01', { payment_terms: [term('2021-05-10T00:00:00.000Z')] }),
          // E: only an AMC period, on an order inactive since June 2025
          order(e, '2015-03-16', inactiveOrder),
          // F: invoiced after its client Inactive Date, G: before it
          order(f, '2018-01-10', { payment_terms: [term('2026-09-01T00:00:00.000Z')] }),
          order(g, '2018-01-10', { payment_terms: [term('2026-05-10T00:00:00.000Z')] }),
        ]),
      ),
    },
    amc: {
      find: jest.fn(() =>
        chain([
          // C: only an AMC period overlapping the FY (Air Niugini)
          amcOf(c, { status: 'active' }, '2026-02-01', '2027-01-31'),
          amcOf(dd, { status: 'active' }, '2019-05-01', '2020-04-30'),
          amcOf(e, inactiveOrder, '2026-05-01', '2027-04-30'),
        ]),
      ),
    },
  });

  it('is a client with an order, an invoiced term or an AMC period in the FY, before any inactive date', async () => {
    const ids = await service.getClientIdsInFY(2026);

    expect([...ids].sort()).toEqual([a, b, c, g].map(String).sort());
  });

  it('uses April to March', async () => {
    expect((await service.getClientIdsInFY(2025)).has(String(c))).toBe(true); // period starts Feb 2026
    expect((await service.getClientIdsInFY(2027)).has(String(c))).toBe(false); // ended Jan 2027
  });
});

describe('ClientService.getAllClients financial year', () => {
  it('filters in the query, so paging and totals cover every client of the FY', async () => {
    const docs = Array.from({ length: 10 }, (_, i) => ({
      _id: oid(),
      orders: [],
      toObject() {
        return { _id: this._id, name: 'Client ' + i };
      },
    }));
    const query = chain(docs);
    const [x, y] = [oid(), oid()];
    const countDocuments = jest.fn().mockResolvedValue(25);
    const service = build({
      client: { countDocuments, find: jest.fn(() => query) },
      order: {
        collection: {
          find: () => ({ project: () => ({ toArray: () => Promise.resolve([]) }) }),
        },
      },
    });
    jest.spyOn(service, 'getClientIdsInFY').mockResolvedValue(new Set([String(x), String(y)]));

    const res = await service.getAllClients(2, 10, false, { financialYear: 2026 });

    expect(countDocuments.mock.calls[0][0]._id).toEqual({ $in: [x, y] });
    expect(query.skip).toHaveBeenCalledWith(10);
    expect(query.limit).toHaveBeenCalledWith(10);
    expect(res.clients).toHaveLength(10);
    expect(res.pagination).toMatchObject({ total: 25, page: 2, pages: 3 });
  });
});

describe('ClientService.deleteClient (item #4)', () => {
  const clientId = String(oid());
  const setup = (orderCount: number) => {
    const clientModel = {
      findById: jest.fn().mockResolvedValue({
        _id: clientId,
        name: 'Acme',
        orders: orderCount ? [oid()] : [],
        is_parent_company: false,
      }),
      deleteById: jest.fn().mockResolvedValue(undefined),
      updateOne: jest.fn(),
    };
    const orderModel = {
      collection: { countDocuments: jest.fn().mockResolvedValue(orderCount) },
      deleteMany: jest.fn(),
    };
    const amcModel = { deleteMany: jest.fn() };
    const reminderModel = { deleteMany: jest.fn().mockResolvedValue(undefined) };
    const service = build({
      client: clientModel,
      order: orderModel,
      amc: amcModel,
      reminder: reminderModel,
    });
    return { service, clientModel, orderModel, amcModel, reminderModel };
  };

  it('refuses with 400 while the client has orders and deletes nothing', async () => {
    const { service, clientModel, orderModel, amcModel } = setup(3);

    await expect(service.deleteClient(clientId)).rejects.toMatchObject({ status: 400 });
    await expect(service.deleteClient(clientId)).rejects.toThrow(
      /Mark its orders inactive, or set the client's Inactive Date/,
    );
    expect(orderModel.deleteMany).not.toHaveBeenCalled();
    expect(amcModel.deleteMany).not.toHaveBeenCalled();
    expect(clientModel.deleteById).not.toHaveBeenCalled();
  });

  it('looks for orders by client_id (string or ObjectId) and by the ids on the client', async () => {
    const { service, orderModel } = setup(1);

    await service.deleteClient(clientId).catch(() => undefined);

    const query = orderModel.collection.countDocuments.mock.calls[0][0];
    expect(query.deleted).toEqual({ $ne: true });
    expect(query.$or[0].client_id.$in.map(String)).toEqual([clientId, clientId]);
    expect(query.$or[1]._id.$in).toHaveLength(1);
  });

  it('still soft-deletes a client with no orders', async () => {
    const { service, clientModel, orderModel, reminderModel } = setup(0);

    const res = await service.deleteClient(clientId);

    expect(res.deletedId).toBe(clientId);
    expect(clientModel.deleteById).toHaveBeenCalledWith(clientId);
    expect(reminderModel.deleteMany).toHaveBeenCalled();
    expect(orderModel.deleteMany).not.toHaveBeenCalled();
  });
});

describe('ClientService.getProfitFromClient (item #16)', () => {
  it('lists the orders of a client even when one order has no AMC', async () => {
    const withAmc = {
      _id: oid(),
      base_cost: 1000,
      status: 'active',
      products: [],
      amc_id: {
        amount: 200,
        payments: [{ status: 'paid' }, { status: 'paid' }, { status: 'to_be_created' }],
      },
    };
    const noAmc = { _id: oid(), base_cost: 500, status: 'inactive', products: [], amc_id: null };
    const service = build({
      client: { findById: jest.fn().mockResolvedValue({ _id: 'c1', orders: [withAmc._id, noAmc._id] }) },
      order: { find: jest.fn(() => ({ populate: () => Promise.resolve([withAmc, noAmc]) })) },
    });

    const res = await service.getProfitFromClient('c1');

    expect(res.orders).toHaveLength(2);
    expect(res.total_profit).toBe(1500);
    expect(res.total_amc_collection).toBe(200); // one paid renewal; the first payment is free
  });
});
