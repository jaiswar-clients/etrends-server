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
