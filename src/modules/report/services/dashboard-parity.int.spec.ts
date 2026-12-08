import { useHarness } from '@test/support/harness';
import { ist } from '@test/support/dates';
import {
  DrilldownCard,
  IDrilldownQuery,
} from '@/modules/report/dto/drilldown.dto';
import { REVENUE_WORLD, seedRevenueWorld } from '@test/support/revenue-world';

// Every card of the Revenue Dashboard opens a drill-down table. The client was
// told the table total equals the card value, so these specs compare the two
// services on the same data (REVENUE_WORLD).
describe('Revenue Dashboard cards and their drill-down tables agree', () => {
  const h = useHarness();
  beforeEach(async () => {
    await seedRevenueWorld(h);
  });

  const query = (
    card: DrilldownCard,
    extra: Partial<IDrilldownQuery> = {},
  ): IDrilldownQuery => ({
    card,
    fiscalYear: REVENUE_WORLD.fiscalYear,
    filter: 'monthly',
    ...extra,
  });
  const total = (rows: any[]) => rows.reduce((sum, r) => sum + r.amount, 0);

  it('Total Revenue, New Sales and AMC tables add up to the dashboard summary', async () => {
    const { summary } = await h.revenue.getRevenueDashboard({
      filter: 'monthly',
      year: 2026,
    });

    const all = (await h.drilldown.getDrilldown(query('total-revenue'))).rows;
    expect(total(all)).toBe(summary.grandTotalRevenue);
    expect(all).toHaveLength(14); // 9 new-sales terms + 5 AMC periods, invoice and paid only
    expect(new Set(all.map((r: any) => r.status))).toEqual(
      new Set(['invoice', 'paid']),
    );

    const newSales = (await h.drilldown.getDrilldown(query('new-sales'))).rows;
    expect(total(newSales)).toBe(summary.totalNewSalesRevenue);
    const amc = (await h.drilldown.getDrilldown(query('amc-revenue'))).rows;
    expect(total(amc)).toBe(summary.totalAMCRevenue);
    expect(
      total((await h.drilldown.getDrilldown(query('revenue-split'))).rows),
    ).toBe(summary.grandTotalRevenue);
  });

  it('every month of the chart opens a table with exactly that month total', async () => {
    const { monthlyBreakdown } = await h.revenue.getRevenueDashboard({
      filter: 'monthly',
      year: 2026,
    });
    expect(monthlyBreakdown.length).toBeGreaterThan(5);
    for (const month of monthlyBreakdown) {
      const table = await h.drilldown.getDrilldown(
        query('revenue-trend', { period: month.period }),
      );
      expect([month.period, total(table.rows)]).toEqual([
        month.period,
        month.totalRevenue,
      ]);
    }
  });

  it('the Expected vs Collected tables add up to the Expected, Invoiced and Collected cards', async () => {
    const card = await h.revenue.getExpectedVsCollected({
      fiscalYear: 2026,
      filter: 'monthly',
    });
    const rows = (
      await h.drilldown.getDrilldown(query('expected-vs-collected'))
    ).rows;

    expect(total(rows)).toBe(card.total.expected);
    expect(
      total(rows.filter((r: any) => ['invoice', 'paid'].includes(r.status))),
    ).toBe(card.total.invoiced);
    expect(total(rows.filter((r: any) => r.status === 'paid'))).toBe(
      card.total.collected,
    );
    expect(total(rows.filter((r: any) => r.category === 'AMC'))).toBe(
      card.amc.expected,
    );
    expect(total(rows.filter((r: any) => r.category === 'New Order'))).toBe(
      card.newSales.expected,
    );
  });

  it('the Expected / Proforma / To be Created cards equal their tables and Expected = Invoiced + Proforma + To be Created', async () => {
    const pipeline = await h.drilldown.getPipelineSummary({ fiscalYear: 2026 });
    expect(pipeline.expected.total).toBe(REVENUE_WORLD.expected.total);
    expect(pipeline.invoiced.total).toBe(REVENUE_WORLD.revenue.total);
    expect(pipeline.proforma.total).toBe(REVENUE_WORLD.proforma);
    expect(pipeline.toBeCreated.total).toBe(REVENUE_WORLD.toBeCreated);
    expect(
      pipeline.invoiced.total +
        pipeline.proforma.total +
        pipeline.toBeCreated.total,
    ).toBe(pipeline.expected.total);

    expect(
      total((await h.drilldown.getDrilldown(query('proforma'))).rows),
    ).toBe(pipeline.proforma.total);
    expect(
      total((await h.drilldown.getDrilldown(query('to-be-created'))).rows),
    ).toBe(pipeline.toBeCreated.total);
    expect(
      total((await h.drilldown.getDrilldown(query('expected-revenue'))).rows),
    ).toBe(pipeline.expected.total);
  });

  it('rows say which date placed them: invoice date, PO date for undated to-be-created / proforma, period start, or the invoice date of a late-invoiced AMC', async () => {
    const rows = (
      await h.drilldown.getDrilldown(query('expected-vs-collected'))
    ).rows;
    const basisOf = (client: string, amount: number, status: string) =>
      rows.find(
        (r: any) =>
          r.clientName === client && r.amount === amount && r.status === status,
      )?.dateBasis;

    expect(basisOf('Alpha Pharma', 400_000, 'invoice')).toBe('Invoice date');
    expect(basisOf('Beta Logistics', 250_000, 'paid')).toBe('Invoice date');
    expect(basisOf('Beta Logistics', 250_000, 'to_be_created')).toBe(
      'PO date (not invoiced)',
    );
    expect(basisOf('Alpha Pharma', 300_000, 'proforma')).toBe(
      'PO date (not invoiced)',
    );
    expect(basisOf('Gamma Steel', 60_000, 'paid')).toBe('AMC period start'); // A3 Jun-Sep
    expect(basisOf('Gamma Steel', 120_000, 'invoice')).toBe(
      'Invoice date (AMC invoiced in a later FY)',
    ); // A3 Mar-Jun 2026
  });

  it('an AMC without an AMC start date: Expected vs Collected and the collection tables count it, Total Revenue and the pipeline cards do not', async () => {
    // Current behaviour, pending a product decision: Expected vs Collected counts AMCs without an AMC start date; Total Revenue does not.
    const client = await h.fx.client({ name: 'Epsilon' });
    const order = await h.fx.order(client, {
      amc_start_date: undefined,
      purchased_date: ist('2026-01-10'),
    });
    await h.fx.amc(client, order, [
      h.fx.amcPayment('2026-05-01', '2027-05-01', 'paid', 33_000),
    ]);

    // Expected vs Collected: the paid 33,000 is expected, invoiced and collected
    const card = await h.revenue.getExpectedVsCollected({
      fiscalYear: REVENUE_WORLD.fiscalYear,
      filter: 'monthly',
    });
    expect(card.amc).toMatchObject({
      expected: REVENUE_WORLD.expected.amc + 33_000,
      invoiced: REVENUE_WORLD.revenue.amc + 33_000,
      collected: REVENUE_WORLD.collected.amc + 33_000,
    });
    expect(card.newSales).toMatchObject({
      expected: REVENUE_WORLD.expected.newSales,
      invoiced: REVENUE_WORLD.revenue.newSales,
      collected: REVENUE_WORLD.collected.newSales,
    });
    expect(card.total).toEqual({
      expected: REVENUE_WORLD.expected.total + 33_000,
      invoiced: REVENUE_WORLD.revenue.total + 33_000,
      collected: REVENUE_WORLD.collected.total + 33_000,
    });
    const collection = (await h.drilldown.getDrilldown(query('amc-collection')))
      .rows;
    expect(
      collection.some(
        (r: any) => r.clientName === 'Epsilon' && r.amount === 33_000,
      ),
    ).toBe(true);
    const expectedTable = (
      await h.drilldown.getDrilldown(query('expected-vs-collected'))
    ).rows;
    expect(total(expectedTable)).toBe(card.total.expected);

    // Total Revenue (dashboard, revenue tables) and the pipeline cards leave it out
    const revenue = (await h.drilldown.getDrilldown(query('amc-revenue'))).rows;
    expect(revenue.some((r: any) => r.clientName === 'Epsilon')).toBe(false);
    expect(
      (
        await h.revenue.getRevenueDashboard({
          filter: 'monthly',
          year: REVENUE_WORLD.fiscalYear,
        })
      ).summary,
    ).toMatchObject({ totalAMCRevenue: REVENUE_WORLD.revenue.amc });
    expect(total(revenue)).toBe(REVENUE_WORLD.revenue.amc);
    const pipeline = await h.drilldown.getPipelineSummary({
      fiscalYear: REVENUE_WORLD.fiscalYear,
    });
    expect(pipeline.invoiced.amc).toBe(REVENUE_WORLD.revenue.amc);
    expect(pipeline.expected.amc).toBe(REVENUE_WORLD.expected.amc);
    expect(pipeline.expected.total).toBe(REVENUE_WORLD.expected.total);
  });
});
