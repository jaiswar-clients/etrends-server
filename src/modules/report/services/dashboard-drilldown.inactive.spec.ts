// server/src/modules/report/services/dashboard-drilldown.inactive.spec.ts
import { Types } from 'mongoose';
import { DashboardDrilldownService } from './dashboard-drilldown.service';
import { RevenueCalculatorService } from './revenue-calculator.service';

const chain = (data: any[]) => {
  const c: any = {
    select: () => c,
    populate: () => c,
    lean: () => Promise.resolve(data),
  };
  return c;
};

describe('DashboardDrilldownService inactive date rule', () => {
  const clientA = new Types.ObjectId();
  const clientB = new Types.ObjectId();
  const payment = (from: string, amount: number) => ({
    from_date: new Date(from),
    to_date: new Date(from),
    amc_rate_amount: amount,
    status: 'paid',
  });
  const amcOf = (client: Types.ObjectId, order: any, payments: any[]) => ({
    _id: new Types.ObjectId(),
    client_id: client,
    order_id: {
      _id: new Types.ObjectId(),
      amc_start_date: new Date('2023-04-01'),
      ...order,
    },
    payments,
  });

  const build = (amcs: any[], clients: any[]) => {
    const empty = { find: jest.fn(() => chain([])) };
    const models = [
      empty, // order
      empty, // license
      empty, // customization
      empty, // additional service
      empty, // product
      { find: jest.fn(() => chain(clients)) }, // client
      { findWithDeleted: jest.fn(() => chain(amcs)) }, // amc
    ] as any[];
    const calc = new (RevenueCalculatorService as any)(...models);
    return new (DashboardDrilldownService as any)(
      ...models,
      calc,
    ) as DashboardDrilldownService;
  };

  const total = (rows: any[]) => rows.reduce((s, r) => s + r.amount, 0);

  it('lists AMC payments dated before the order inactive date and hides the rest', async () => {
    const service = build(
      [
        amcOf(
          clientA,
          {
            status: 'inactive',
            status_logs: [{ to: 'inactive', date: new Date('2023-09-15') }],
          },
          [payment('2023-05-01', 1000), payment('2023-10-01', 2000)],
        ),
      ],
      [{ _id: clientA, name: 'Acme' }],
    );

    const res = await service.getDrilldown({
      card: 'amc-collection',
      fiscalYear: 2023,
    });

    expect(total(res.rows)).toBe(1000);
  });

  it('hides AMC payments dated on or after the client Inactive Date', async () => {
    const service = build(
      [
        amcOf(clientA, { status: 'active' }, [
          payment('2023-05-01', 500),
          payment('2023-09-01', 700),
        ]),
        amcOf(clientB, { status: 'active' }, [payment('2023-09-01', 300)]),
      ],
      [
        { _id: clientA, name: 'Acme', inactive_date: new Date('2023-08-01') },
        { _id: clientB, name: 'Beta' },
      ],
    );

    const res = await service.getDrilldown({
      card: 'amc-collection',
      fiscalYear: 2023,
    });

    expect(total(res.rows)).toBe(500 + 300);
  });
});
