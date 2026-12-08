// server/src/modules/report/services/client-health.spec.ts
import { Types } from 'mongoose';
import { DashboardDrilldownService } from './dashboard-drilldown.service';
import { RevenueCalculatorService } from './revenue-calculator.service';

const chain = (data: any) => {
  const c: any = {
    select: () => c,
    populate: () => c,
    lean: () => Promise.resolve(data),
  };
  return c;
};

/**
 * Revenue Dashboard "Client Health" card (client item #14): one definition of
 * "active in the FY" shared by the card and its drill-down table.
 */
describe('Client Health', () => {
  const ids = {
    a: new Types.ObjectId(),
    b: new Types.ObjectId(),
    c: new Types.ObjectId(),
    parent: new Types.ObjectId(),
    ghost: new Types.ObjectId(), // deleted client: orders still point at it
  };
  const order = (client: Types.ObjectId, terms: any[], extra: any = {}) => ({
    _id: new Types.ObjectId(),
    client_id: client,
    status: 'active',
    payment_terms: terms,
    ...extra,
  });
  const term = (invoiceDate: string, status = 'invoice') => ({
    invoice_date: invoiceDate, // stored as an ISO string
    status,
    calculated_amount: 1000,
  });
  const amcOf = (client: Types.ObjectId, ord: any, payments: any[]) => ({
    _id: new Types.ObjectId(),
    client_id: client,
    order_id: ord,
    payments,
  });
  const amcPayment = (from: string, status: string) => ({
    from_date: new Date(from),
    to_date: new Date(from),
    status,
  });

  const clients = [
    { _id: ids.a, name: 'Acme', industry: 'Pharma' },
    { _id: ids.b, name: 'Beta', industry: 'Pharma' },
    { _id: ids.c, name: 'Gamma', industry: 'Pharma' },
    { _id: ids.parent, name: 'Holding', is_parent_company: true },
  ];

  const build = (data: { clients?: any[]; orders?: any[]; amcs?: any[] }) => {
    const empty = { find: jest.fn(() => chain([])) };
    const models = [
      { find: jest.fn(() => chain(data.orders ?? [])) }, // order
      empty, // license
      empty, // customization
      empty, // additional service
      empty, // product
      { find: jest.fn(() => chain(data.clients ?? clients)) }, // client
      { findWithDeleted: jest.fn(() => chain(data.amcs ?? [])) }, // amc
    ] as any[];
    const calc = new (RevenueCalculatorService as any)(...models);
    const drilldown = new (DashboardDrilldownService as any)(...models, calc);
    return {
      calc: calc as RevenueCalculatorService,
      drilldown: drilldown as DashboardDrilldownService,
    };
  };

  it('counts only non-deleted, non-parent clients and never more active than listed', async () => {
    const { calc } = build({
      orders: [
        order(ids.a, [term('2023-06-15T00:00:00.000Z')]),
        order(ids.ghost, [term('2023-06-15T00:00:00.000Z')]),
      ],
    });

    const result = await calc.getClientHealthMetrics(2023);

    expect(result.totalClients).toBe(3); // Acme, Beta, Gamma (the parent company is not a client)
    expect(result.activeClients).toBe(1); // Acme; the deleted client's order adds nothing
    expect(result.inactiveClients).toBe(2);
    expect(result.activePercentage).toBeCloseTo(33.33, 1);
  });

  it('keeps FY activity as the definition: an invoiced term or a non-proforma AMC payment', async () => {
    const { calc } = build({
      orders: [order(ids.a, [term('2024-06-15T00:00:00.000Z')])], // other FY
      amcs: [
        amcOf(ids.b, { status: 'active' }, [
          amcPayment('2023-09-01', 'to_be_created'),
        ]),
        amcOf(ids.c, { status: 'active' }, [
          amcPayment('2023-09-01', 'proforma'),
        ]),
      ],
    });

    const result = await calc.getClientHealthMetrics(2023);

    expect(result.activeClients).toBe(1); // only Beta
  });

  it('ignores order terms and AMC payments dated on or after the inactive date', async () => {
    const inactiveOrder = {
      status: 'inactive',
      status_logs: [{ to: 'inactive', date: new Date('2023-07-01') }],
    };
    const { calc } = build({
      orders: [
        order(ids.a, [term('2023-09-15T00:00:00.000Z')], inactiveOrder), // after: not active
        order(ids.b, [term('2023-05-15T00:00:00.000Z')], inactiveOrder), // before: active
      ],
      amcs: [
        amcOf(ids.c, { status: 'inactive', ...inactiveOrder }, [
          amcPayment('2023-09-01', 'paid'), // after: not active
        ]),
      ],
    });

    const result = await calc.getClientHealthMetrics(2023);

    expect(result.activeClients).toBe(1); // only Beta
  });

  it('stops counting a client after its Inactive Date', async () => {
    const { calc } = build({
      clients: [
        { _id: ids.a, name: 'Acme', inactive_date: new Date('2023-08-01') },
        { _id: ids.b, name: 'Beta' },
      ],
      orders: [
        order(ids.a, [term('2023-09-15T00:00:00.000Z')]),
        order(ids.b, [term('2023-09-15T00:00:00.000Z')]),
      ],
    });

    const result = await calc.getClientHealthMetrics(2023);

    expect(result.totalClients).toBe(2);
    expect(result.activeClients).toBe(1); // only Beta
  });

  it('counts overdue only for listed clients: not parent companies or deleted clients', async () => {
    const overdueTerm = term('2023-01-15T00:00:00.000Z'); // invoiced, unpaid, long overdue
    const overdueAmc = {
      ...amcPayment('2023-01-01', 'invoice'),
      invoice_date: new Date('2023-01-15'),
    };
    const { calc } = build({
      orders: [
        order(ids.a, [overdueTerm]),
        order(ids.parent, [overdueTerm]), // parent company: not listed
        order(ids.ghost, [overdueTerm]), // deleted client: not listed
      ],
      amcs: [
        amcOf(ids.b, { status: 'active' }, [overdueAmc]),
        amcOf(ids.parent, { status: 'active' }, [overdueAmc]),
        amcOf(ids.ghost, { status: 'active' }, [overdueAmc]),
      ],
    });

    const result = await calc.getClientHealthMetrics(2023);

    // Acme (order) and Beta (AMC) only
    expect(result.overdueClients.over90Days).toBe(2);
  });

  it('keeps applying the inactive rule to overdue terms of listed clients', async () => {
    const overdueTerm = term('2023-01-15T00:00:00.000Z');
    const { calc } = build({
      orders: [
        order(ids.a, [overdueTerm]),
        // inactive since before the term was invoiced: not overdue
        order(ids.c, [overdueTerm], {
          status: 'inactive',
          status_logs: [{ to: 'inactive', date: new Date('2022-12-01') }],
        }),
      ],
    });

    const result = await calc.getClientHealthMetrics(2023);

    expect(result.overdueClients.over90Days).toBe(1); // only Acme
  });

  it('the card and its drill-down table agree', async () => {
    const { calc, drilldown } = build({
      orders: [order(ids.a, [term('2023-06-15T00:00:00.000Z')])],
      amcs: [
        amcOf(ids.b, { status: 'active' }, [amcPayment('2023-09-01', 'paid')]),
      ],
    });

    const card = await calc.getClientHealthMetrics(2023);
    const table = await drilldown.getDrilldown({
      card: 'client-health',
      fiscalYear: 2023,
    });

    const active = table.rows.filter((r: any) => r.activity === 'Active');
    expect(table.rows).toHaveLength(card.totalClients);
    expect(active).toHaveLength(card.activeClients);
    expect(active.map((r: any) => r.clientName).sort()).toEqual([
      'Acme',
      'Beta',
    ]);
    expect(table.rows.map((r: any) => r.clientName)).not.toContain('Holding');
  });
});
