import { Harness } from './harness';
import { ist, istIso } from './dates';

/**
 * One small company, shaped like production data, for financial year 2026-27
 * (1 Apr 2026 - 31 Mar 2027). Every number the Revenue Dashboard tests expect
 * comes from this table.
 *
 * NEW SALES (all amounts in rupees)
 *   Alpha O1  PO 10 Apr:  30% paid (invoiced 12 Apr) 300,000 | 40% invoiced 15 Jun 400,000 | 30% proforma, undated 300,000
 *   Beta  O2  PO 5 Jul:   50% to be created, undated 250,000 | 50% paid (invoiced 20 Jul) 250,000
 *                         | PAID term with NO invoice date 35,000 (bad data, see O4; O2 is fetched by the revenue query
 *                         anyway because of its dated term, so only the per-term guard keeps this out of the revenue)
 *   Alpha O3  PO 20 Mar 2026 (FY25-26): invoiced 1 Apr 2026 (first minute of the FY) 100,000
 *                         | paid, invoiced 31 Mar 2027 (last day) 70,000 | invoiced 1 Apr 2027 (next FY) 55,000
 *   Beta  O4  PO 15 Sep:  PAID term with NO invoice date 50,000 (bad data: never revenue, never a PO-date fallback;
 *                         the order has no dated term, so the revenue query does not even fetch it)
 *   Alpha C1  customization 200,000, PO 1 Aug: 'advance' paid 10 Aug 100,000 | 'balance' to be created, undated 100,000
 *   Alpha C2  legacy customization (no terms) 80,000, invoice 5 Sep
 *   Alpha C3  customization 999,999 paid 10 Sep, SOFT-DELETED
 *   Beta  L1  licence 5 x 10,000: one term paid 10 Oct 50,000
 *   Beta  L2  licence without a rate: paid 12 Oct (base 0: skipped)
 *   Alpha S1  additional service 30,000, invoice 3 Nov
 *   Alpha S2  additional service 15,000, proforma, PO 20 Nov, undated
 *
 * AMC
 *   Alpha A1 (12-month cycles): 2025-26 paid 200,000 | 2026-27 paid 200,000 | 2027-28 to be created 200,000
 *   Beta  A2: 1 May 2026 - 1 May 2027 invoiced 12 May 150,000 | next year to be created 150,000
 *   Gamma A3 (3-month cycles): 1 Mar-1 Jun 2026 invoice dated 20 Apr 2026 (FY25-26 period, invoiced in FY26-27) 120,000
 *                         | Jun-Sep paid 60,000 | Sep-Dec proforma 75,000 | Dec-Mar to be created 90,000
 *                         | 1 Apr-1 Jul 2027 invoiced in advance on 15 Mar 2027 40,000
 *   Delta A4 (6-month cycles, order inactive since 15 Aug 2026): Oct 2025-Apr 2026 paid 50,000 | Apr-Oct 2026 paid 50,000
 *                         | Oct 2026-Apr 2027 paid 50,000 (after the inactive date: not counted)
 *
 * FY26-27 results
 *   revenue (invoice + paid)  new sales 1,380,000 | AMC 580,000 | total 1,960,000
 *   expected                  new sales 2,045,000 | AMC 745,000 | total 2,790,000
 *   collected (paid)          new sales   770,000 | AMC 310,000 | total 1,080,000
 *   proforma 390,000 (300,000 + 15,000 + 75,000) | to be created 440,000 (250,000 + 100,000 + 90,000)
 */
export const REVENUE_WORLD = {
  fiscalYear: 2026,
  revenue: { newSales: 1_380_000, amc: 580_000, total: 1_960_000 },
  expected: { newSales: 2_045_000, amc: 745_000, total: 2_790_000 },
  collected: { newSales: 770_000, amc: 310_000, total: 1_080_000 },
  proforma: 390_000,
  toBeCreated: 440_000,
} as const;

export const seedRevenueWorld = async (h: Harness) => {
  const { fx, models } = h;
  const lars = await fx.product({ name: 'Laser Audit', short_name: 'LARS' });
  const alpha = await fx.client({ name: 'Alpha Pharma' });
  const beta = await fx.client({ name: 'Beta Logistics' });
  const gamma = await fx.client({
    name: 'Gamma Steel',
    amc_frequency_in_months: 3,
  });
  const delta = await fx.client({
    name: 'Delta Labs',
    amc_frequency_in_months: 6,
  });
  const products = [lars._id];

  const o1 = await fx.order(alpha, {
    products,
    purchased_date: ist('2026-04-10'),
    payment_terms: [
      fx.orderTerm('30% with PO', 300_000, 'paid', '2026-04-12', {
        payment_receive_date: istIso('2026-05-02'),
      }),
      fx.orderTerm('40% on delivery', 400_000, 'invoice', '2026-06-15'),
      fx.orderTerm('30% on go-live', 300_000, 'proforma'),
    ],
  });
  const o2 = await fx.order(beta, {
    products,
    base_cost: 535_000, // = the sum of its three terms (250,000 + 250,000 + 35,000)
    amc_rate: { percentage: 30, amount: 150_000 },
    purchased_date: ist('2026-07-05'),
    amc_start_date: ist('2026-05-01'),
    payment_terms: [
      fx.orderTerm('50% with PO', 250_000, 'to_be_created'),
      fx.orderTerm('50% on delivery', 250_000, 'paid', '2026-07-20'),
      fx.orderTerm('Paid, invoice date never entered', 35_000, 'paid'),
    ],
  });
  const o3 = await fx.order(alpha, {
    products,
    purchased_date: ist('2026-03-20'),
    amc_start_date: undefined,
    payment_terms: [
      fx.orderTerm('First minute of FY26-27', 100_000, 'invoice', '2026-04-01'),
      fx.orderTerm('Last day of FY26-27', 70_000, 'paid', '2027-03-31'),
      fx.orderTerm('First day of FY27-28', 55_000, 'invoice', '2027-04-01'),
    ],
  });
  const o4 = await fx.order(beta, {
    products,
    purchased_date: ist('2026-09-15'),
    amc_start_date: undefined,
    payment_terms: [fx.orderTerm('Paid, never invoiced', 50_000, 'paid')],
  });
  const oc = await fx.order(gamma, {
    products,
    base_cost: 600_000,
    purchased_date: ist('2026-03-01'),
    amc_start_date: ist('2026-03-01'),
    payment_terms: [fx.orderTerm('Full', 600_000, 'paid', '2026-03-05')],
  });
  const od = await fx.order(delta, {
    products,
    base_cost: 400_000,
    purchased_date: ist('2025-10-01'),
    amc_start_date: ist('2025-10-01'),
    status: 'inactive',
    status_logs: [{ from: 'active', to: 'inactive', date: ist('2026-08-15') }],
    payment_terms: [fx.orderTerm('Full', 400_000, 'paid', '2025-10-05')],
  });

  const a1 = await fx.amc(alpha, o1, [
    fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
    fx.amcPayment('2026-04-01', '2027-04-01', 'paid', 200_000, {
      invoice_date: ist('2026-04-20'),
    }),
    fx.amcPayment('2027-04-01', '2028-04-01', 'to_be_created', 200_000),
  ]);
  const a2 = await fx.amc(beta, o2, [
    fx.amcPayment('2026-05-01', '2027-05-01', 'invoice', 150_000, {
      invoice_date: ist('2026-05-12'),
    }),
    fx.amcPayment('2027-05-01', '2028-05-01', 'to_be_created', 150_000),
  ]);
  const a3 = await fx.amc(gamma, oc, [
    fx.amcPayment('2026-03-01', '2026-06-01', 'invoice', 120_000, {
      invoice_date: ist('2026-04-20'),
    }),
    fx.amcPayment('2026-06-01', '2026-09-01', 'paid', 60_000, {
      invoice_date: ist('2026-06-05'),
    }),
    fx.amcPayment('2026-09-01', '2026-12-01', 'proforma', 75_000, {
      proforma_date: ist('2026-08-25'),
    }),
    fx.amcPayment('2026-12-01', '2027-03-01', 'to_be_created', 90_000),
    fx.amcPayment('2027-04-01', '2027-07-01', 'invoice', 40_000, {
      invoice_date: ist('2027-03-15'),
    }),
  ]);
  const a4 = await fx.amc(delta, od, [
    fx.amcPayment('2025-10-01', '2026-04-01', 'paid', 50_000),
    fx.amcPayment('2026-04-01', '2026-10-01', 'paid', 50_000),
    fx.amcPayment('2026-10-01', '2027-04-01', 'paid', 50_000),
  ]);

  const c1 = await fx.customization(o1, {
    cost: 200_000,
    purchased_date: ist('2026-08-01'),
    payment_status: 'invoice',
    payment_terms: [
      fx.itemTerm('50% advance', 100_000, 'paid', '2026-08-10'),
      fx.itemTerm('50% balance', 100_000, 'to_be_created'),
    ],
  });
  const c2 = await fx.customization(o1, {
    cost: 80_000,
    purchased_date: ist('2026-09-01'),
    payment_status: 'invoice',
    invoice_date: ist('2026-09-05'),
    payment_terms: [],
  });
  const c3 = await fx.customization(o1, {
    cost: 999_999,
    payment_status: 'paid',
    invoice_date: ist('2026-09-10'),
  });
  await fx.softDelete(models.customization, c3._id);
  const l1 = await fx.license(o2, {
    purchase_date: ist('2026-10-01'),
    payment_status: 'paid',
    payment_terms: [fx.itemTerm('Full Payment', 50_000, 'paid', '2026-10-10')],
  });
  const l2 = await fx.license(o2, {
    rate: undefined,
    total_license: 3,
    payment_status: 'paid',
    invoice_date: ist('2026-10-12'),
  });
  const s1 = await fx.additionalService(o1, {
    cost: 30_000,
    payment_status: 'invoice',
    invoice_date: ist('2026-11-03'),
  });
  const s2 = await fx.additionalService(o1, {
    cost: 15_000,
    payment_status: 'proforma',
    purchased_date: ist('2026-11-20'),
  });

  return {
    lars,
    alpha,
    beta,
    gamma,
    delta,
    o1,
    o2,
    o3,
    o4,
    oc,
    od,
    a1,
    a2,
    a3,
    a4,
    c1,
    c2,
    c3,
    l1,
    l2,
    s1,
    s2,
  };
};

export type RevenueWorld = Awaited<ReturnType<typeof seedRevenueWorld>>;
