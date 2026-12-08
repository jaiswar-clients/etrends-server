import { useHarness } from '@test/support/harness';
import { ist, istIso } from '@test/support/dates';
import {
  REVENUE_WORLD,
  RevenueWorld,
  seedRevenueWorld,
} from '@test/support/revenue-world';

// Real schemas, real queries, in-memory MongoDB. Every number comes from the
// table at the top of test/support/revenue-world.ts.
describe('Revenue Dashboard numbers (RevenueCalculatorService)', () => {
  const h = useHarness();
  let w: RevenueWorld;
  beforeEach(async () => {
    w = await seedRevenueWorld(h);
  });

  const dashboard = (
    year: number = REVENUE_WORLD.fiscalYear,
    extra: any = {},
  ) => h.revenue.getRevenueDashboard({ filter: 'monthly', year, ...extra });
  const expectedVsCollected = (
    fiscalYear: number = REVENUE_WORLD.fiscalYear,
    extra: any = {},
  ) =>
    h.revenue.getExpectedVsCollected({
      fiscalYear,
      filter: 'monthly',
      ...extra,
    });
  const row = (rows: any[], period: string) =>
    rows.find((r) => r.period === period);

  it('FY26-27: totals and the month-by-month split of new sales and AMC', async () => {
    const { summary, monthlyBreakdown } = await dashboard();

    expect(summary).toEqual({
      totalNewSalesRevenue: 1_380_000,
      totalAMCRevenue: 580_000,
      grandTotalRevenue: 1_960_000,
    });
    expect(
      monthlyBreakdown.map((m: any) => [
        m.period,
        m.newSalesRevenue,
        m.amcRevenue,
      ]),
    ).toEqual([
      ['Apr FY26-27', 400_000, 370_000],
      ['May FY26-27', 0, 150_000],
      ['Jun FY26-27', 400_000, 60_000],
      ['Jul FY26-27', 250_000, 0],
      ['Aug FY26-27', 100_000, 0],
      ['Sep FY26-27', 80_000, 0],
      ['Oct FY26-27', 50_000, 0],
      ['Nov FY26-27', 30_000, 0],
      ['Mar FY26-27', 70_000, 0],
    ]);

    // the order-type filter keeps one stream
    expect(
      (await dashboard(2026, { orderTypes: 'new' })).summary,
    ).toMatchObject({ totalNewSalesRevenue: 1_380_000, totalAMCRevenue: 0 });
    expect(
      (await dashboard(2026, { orderTypes: 'amc' })).summary,
    ).toMatchObject({ totalNewSalesRevenue: 0, totalAMCRevenue: 580_000 });
  });

  it('new sales are placed by invoice date only: a PO date, a proforma or a paid term without an invoice date earns nothing', async () => {
    // Rule: invoice_date ONLY, status invoice or paid. Past bug: payment_terms.invoice_date is an
    // ISO STRING, and Date bounds in the query matched nothing.
    const { monthlyBreakdown } = await dashboard();
    // O1 was bought on 10 Apr but only 300,000 + 100,000 (O3) is invoiced in April; the 300,000 proforma is not revenue
    expect(row(monthlyBreakdown, 'Apr FY26-27').newSalesRevenue).toBe(400_000);
    // O2 (PO 5 Jul): the undated 250,000 term is not revenue, the paid one is
    expect(row(monthlyBreakdown, 'Jul FY26-27').newSalesRevenue).toBe(250_000);
    // O4: paid but never invoiced; no month may pick up its 50,000 (PO date 15 Sep)
    expect(row(monthlyBreakdown, 'Sep FY26-27').newSalesRevenue).toBe(80_000);
  });

  it('financial years run from India midnight: 1 Apr 2026 and 31 Mar 2027 are FY26-27, 1 Apr 2027 is FY27-28', async () => {
    // O3's terms as stored: ISO strings of India midnight, e.g. 1 Apr 2026 = '2026-03-31T18:30:00.000Z'
    const stored = await h.fx.raw(h.models.order, w.o3._id);
    expect(stored.payment_terms.map((t: any) => t.invoice_date)).toEqual([
      istIso('2026-04-01'),
      istIso('2027-03-31'),
      istIso('2027-04-01'),
    ]);

    const fy26 = await dashboard(2026);
    expect(row(fy26.monthlyBreakdown, 'Mar FY26-27').newSalesRevenue).toBe(
      70_000,
    );

    const fy27 = await dashboard(2027);
    expect(fy27.summary).toEqual({
      totalNewSalesRevenue: 55_000, // O3 term invoiced 1 Apr 2027
      totalAMCRevenue: 40_000, // A3 period starting 1 Apr 2027 (advance invoice keeps its period start)
      grandTotalRevenue: 95_000,
    });
  });

  it('an AMC period is revenue of exactly one financial year: the late-invoice rule moves it from FY25-26 to FY26-27', async () => {
    // A3's 1 Mar - 1 Jun 2026 period starts in FY25-26 but is invoiced on 20 Apr 2026 (client rule 2026-12-08)
    const fy25 = await dashboard(2025);
    expect(fy25.summary).toEqual({
      totalNewSalesRevenue: 1_000_000, // Gamma 600,000 (5 Mar 2026) + Delta 400,000 (5 Oct 2025)
      totalAMCRevenue: 250_000, // A1 200,000 + A4 50,000, and NOT A3's 120,000
      grandTotalRevenue: 1_250_000,
    });
    const fy26 = await dashboard(2026);
    expect(row(fy26.monthlyBreakdown, 'Apr FY26-27').amcRevenue).toBe(
      200_000 + 120_000 + 50_000,
    );
  });

  it('AMC revenue is placed by the period start and stops at the inactive date of the order', async () => {
    // A4: order inactive since 15 Aug 2026: the Apr-Oct 2026 period (starts before) counts, Oct 2026-Apr 2027 does not
    const amc = await h.revenue.calculateAMCRevenue(
      ist('2026-04-01'),
      new Date(2027, 2, 31, 23, 59, 59),
      'monthly',
    );
    expect(amc.get('Oct FY26-27')).toBeUndefined();
    expect(amc.get('Apr FY26-27')).toBe(370_000);
    // proforma and to-be-created periods are not revenue
    expect(amc.get('Sep FY26-27')).toBeUndefined();
    expect(amc.get('Dec FY26-27')).toBeUndefined();
  });

  it('new-sales revenue ignores the inactive date: an invoice already raised on an inactive order still counts', async () => {
    // Documented decision (CLAUDE.md "Not covered on purpose"): only AMC rows follow the inactive date
    await h.models.order.updateOne(
      { _id: w.od._id },
      {
        $push: {
          payment_terms: h.fx.orderTerm(
            'Invoice after the inactive date',
            25_000,
            'invoice',
            '2026-09-01',
          ),
        },
      },
    );
    const { summary, monthlyBreakdown } = await dashboard();
    expect(row(monthlyBreakdown, 'Sep FY26-27').newSalesRevenue).toBe(
      80_000 + 25_000,
    );
    expect(summary.totalNewSalesRevenue).toBe(1_405_000);
    expect(summary.totalAMCRevenue).toBe(580_000);
  });

  it('standalone items: terms are placed by their own invoice date, a legacy item is one 100% term, deleted items and licences without a rate earn nothing', async () => {
    const { monthlyBreakdown } = await dashboard();
    expect(row(monthlyBreakdown, 'Aug FY26-27').newSalesRevenue).toBe(100_000); // C1 advance only
    expect(row(monthlyBreakdown, 'Sep FY26-27').newSalesRevenue).toBe(80_000); // C2 legacy item; C3 (999,999) is soft-deleted
    expect(row(monthlyBreakdown, 'Oct FY26-27').newSalesRevenue).toBe(50_000); // L1 (5 x 10,000); L2 has no rate
    expect(row(monthlyBreakdown, 'Nov FY26-27').newSalesRevenue).toBe(30_000); // S1 invoice; S2 proforma
  });

  it('Expected vs Collected: expected >= invoiced >= collected, and the invoiced total is the dashboard revenue', async () => {
    const r = await expectedVsCollected();
    expect(r.fiscalYear).toBe('FY26-27');
    expect(r.newSales).toMatchObject({
      expected: 2_045_000,
      invoiced: 1_380_000,
      collected: 770_000,
    });
    expect(r.amc).toMatchObject({
      expected: 745_000,
      invoiced: 580_000,
      collected: 310_000,
    });
    expect(r.total).toEqual({
      expected: 2_790_000,
      invoiced: 1_960_000,
      collected: 1_080_000,
    });
    expect(r.total.invoiced).toBe(
      (await dashboard()).summary.grandTotalRevenue,
    );
    for (const p of [...r.newSales.breakdown, ...r.amc.breakdown]) {
      expect(p.expected).toBeGreaterThanOrEqual(p.invoiced);
      expect(p.invoiced).toBeGreaterThanOrEqual(p.collected);
    }
  });

  it('Expected places an undated to-be-created or proforma term by the PO date, and never an undated paid term', async () => {
    const r = await expectedVsCollected();
    // April: O1 paid 300,000 + O1 proforma 300,000 (PO 10 Apr) + O3 invoice 100,000
    expect(row(r.newSales.breakdown, 'Apr FY26-27')).toEqual({
      period: 'Apr FY26-27',
      expected: 700_000,
      invoiced: 400_000,
      collected: 300_000,
    });
    // July: O2 to-be-created 250,000 (PO 5 Jul) + paid 250,000
    expect(row(r.newSales.breakdown, 'Jul FY26-27')).toEqual({
      period: 'Jul FY26-27',
      expected: 500_000,
      invoiced: 250_000,
      collected: 250_000,
    });
    // September has only C2 (80,000): O4's paid, undated 50,000 appears nowhere
    expect(row(r.newSales.breakdown, 'Sep FY26-27')).toMatchObject({
      expected: 80_000,
    });
  });

  it('a legacy "pending" term counts as to be created: expected, not invoiced', async () => {
    // Prod rows written before 2026-11-21 may still say 'pending' (payment_terms is not validated)
    await h.models.order.updateOne(
      { _id: w.o2._id },
      {
        $push: {
          payment_terms: h.fx.orderTerm('Legacy balance', 20_000, 'pending'),
        },
      },
    );
    const r = await expectedVsCollected();
    expect(r.newSales.expected).toBe(2_045_000 + 20_000);
    expect(r.newSales.invoiced).toBe(1_380_000);
    expect(row(r.newSales.breakdown, 'Jul FY26-27').expected).toBe(
      500_000 + 20_000,
    );
  });
});
