// server/src/modules/report/services/revenue-calculator.inactive.spec.ts
import { Types } from 'mongoose';
import { RevenueCalculatorService } from './revenue-calculator.service';

// Minimal chainable query mock: find().select().populate().lean()
const chain = (data: any) => {
  const c: any = {
    select: () => c,
    populate: () => c,
    lean: () => Promise.resolve(data),
  };
  return c;
};

/**
 * Inactive date rule on the AMC revenue sites: AMC payments dated before the
 * order's / client's inactive date still count, payments on or after it do not.
 */
describe('RevenueCalculatorService inactive date rule', () => {
  const clientA = new Types.ObjectId();
  const clientB = new Types.ObjectId();
  const payment = (from: string, amount: number, status = 'paid') => ({
    from_date: new Date(from),
    to_date: new Date(from),
    amc_rate_amount: amount,
    status,
  });
  const order = (extra: Record<string, unknown>) => ({
    _id: new Types.ObjectId(),
    amc_start_date: new Date('2023-04-01'),
    status: 'active',
    ...extra,
  });
  const amcOf = (client: Types.ObjectId, ord: any, payments: any[]) => ({
    _id: new Types.ObjectId(),
    client_id: client,
    order_id: ord,
    payments,
  });

  const build = (amcs: any[], clients: any[] = []) => {
    const empty = { find: jest.fn(() => chain([])) };
    const clientModel = { find: jest.fn(() => chain(clients)) };
    const amcModel = { findWithDeleted: jest.fn(() => chain(amcs)) };
    return new (RevenueCalculatorService as any)(
      empty, // order
      empty, // license
      empty, // customization
      empty, // additional service
      empty, // product
      clientModel,
      amcModel,
    ) as RevenueCalculatorService;
  };

  const start = new Date('2023-04-01');
  const end = new Date('2024-03-31');

  it('calculateAMCRevenue keeps payments before the order inactive date and drops the rest', async () => {
    const inactiveOrder = order({
      status: 'inactive',
      status_logs: [{ from: 'active', to: 'inactive', date: new Date('2023-09-15') }],
    });
    const service = build([
      amcOf(clientA, inactiveOrder, [
        payment('2023-05-01', 1000),
        payment('2023-10-01', 2000),
      ]),
      amcOf(clientB, order({}), [payment('2023-10-01', 400)]),
    ]);

    const result = await service.calculateAMCRevenue(start, end, 'yearly');

    expect(result.get('FY23-24')).toBe(1000 + 400);
  });

  it('calculateAMCRevenue stops counting a client after its Inactive Date', async () => {
    const service = build(
      [
        amcOf(clientA, order({}), [
          payment('2023-05-01', 500),
          payment('2023-09-01', 700),
        ]),
        amcOf(clientB, order({}), [payment('2023-09-01', 300)]),
      ],
      [{ _id: clientA, name: 'Acme', inactive_date: new Date('2023-08-01') }],
    );

    const result = await service.calculateAMCRevenue(start, end, 'yearly');

    expect(result.get('FY23-24')).toBe(500 + 300);
  });

  it('calculateAMCRevenue still drops every payment of an inactive order with no date on record', async () => {
    const service = build([
      amcOf(clientA, order({ status: 'inactive' }), [payment('2023-05-01', 9999)]),
    ]);

    const result = await service.calculateAMCRevenue(start, end, 'yearly');

    expect(result.get('FY23-24')).toBeUndefined();
  });

  it('getExpectedVsCollected applies the same rule to the AMC rows', async () => {
    const inactiveOrder = order({
      status: 'inactive',
      cancelled_at: new Date('2023-09-15'),
    });
    const service = build([
      amcOf(clientA, inactiveOrder, [
        payment('2023-05-01', 1000),
        payment('2023-10-01', 2000, 'to_be_created'),
      ]),
    ]);

    const result = await service.getExpectedVsCollected({
      fiscalYear: 2023,
      filter: 'yearly',
      orderTypes: 'amc',
    } as any);

    expect(result.amc.collected).toBe(1000);
    expect(result.amc.expected).toBe(1000);
  });

  it('getClientWiseRevenueBreakdown applies the same rule per client', async () => {
    const inactiveOrder = order({
      status: 'inactive',
      status_logs: [{ to: 'inactive', date: new Date('2023-09-15') }],
    });
    const service = build(
      [
        amcOf(clientA, inactiveOrder, [
          payment('2023-05-01', 1000),
          payment('2023-10-01', 2000),
        ]),
      ],
      [{ _id: clientA, name: 'Acme', industry: 'Pharma' }],
    );

    const result = await service.getClientWiseRevenueBreakdown(2023, 'amc');

    expect(result.totalAMC).toBe(1000);
    expect(result.clients.map((c) => [c.clientName, c.amcRevenue])).toEqual([
      ['Acme', 1000],
    ]);
  });
});
