import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { SoftDeleteModel } from 'mongoose-delete';
import { Order, OrderDocument } from '@/db/schema/order/product-order.schema';
import { License, LicenseDocument } from '@/db/schema/order/license.schema';
import { Customization, CustomizationDocument } from '@/db/schema/order/customization.schema';
import { AdditionalService, AdditionalServiceDocument } from '@/db/schema/order/additional-service.schema';
import { Product, ProductDocument } from '@/db/schema/product.schema';
import { Client, ClientDocument } from '@/db/schema/client.schema';
import { AMC, AMCDocument, PAYMENT_STATUS_ENUM } from '@/db/schema/amc/amc.schema';
import { normalizePaymentStatus } from '@/common/types/enums/order.enum';
import {
  clientInactiveDatesOf,
  inactiveSince,
  isInactiveOn,
  loadClientInactiveDates,
  refKey,
} from '@/modules/order/utils/inactive-rule';
import {
  IItemPaymentTerm,
  customizationBaseAmount,
  effectivePaymentTerms,
  licenseBaseAmount,
  standaloneTermsDateFilter,
  termAmount,
} from '@/modules/order/utils/standalone-payment-terms';

/** One payment term of a standalone customization / license (see standaloneTermRows). */
export interface IStandaloneTermRow {
  kind: 'customization' | 'license';
  item: any;
  term: IItemPaymentTerm;
  termIndex: number;
  status: string;
  date: Date;
  amount: number;
}

const toValidDate = (v: unknown): Date | null => {
  if (!v) return null;
  const d = new Date(v as any);
  return isNaN(d.getTime()) ? null : d;
};

/** Start year of the Indian financial year (Apr–Mar) holding a date; local time, like getFiscalYearRange. */
const fiscalYearOf = (d: Date): number =>
  d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
import {
  IRevenueDashboardResponse,
  IMonthlyRevenueBreakdown,
  IExpectedVsCollectedResponse,
  IPeriodBreakdown,
  ICollectionTotals,
  IMonthlyBreakdown,
  IMonthlyBreakdownDetail,
  IRevenueDashboardQuery,
  IExpectedVsCollectedQuery,
  IMonthlyBreakdownQuery,
  IClientHealthMetrics,
  IClientRevenueData,
  ITopPerformersResponse,
  IIndustryBreakdown,
  IClientConcentrationRisk,
  IClientHealthDashboardResponse,
  IClientWiseRevenue,
  IClientWiseRevenueResponse,
} from '../dto/revenue-report.dto';

@Injectable()
export class RevenueCalculatorService {
  constructor(
    @InjectModel(Order.name)
    private orderModel: SoftDeleteModel<OrderDocument>,
    @InjectModel(License.name)
    private licenseModel: SoftDeleteModel<LicenseDocument>,
    @InjectModel(Customization.name)
    private customizationModel: SoftDeleteModel<CustomizationDocument>,
    @InjectModel(AdditionalService.name)
    private additionalServiceModel: SoftDeleteModel<AdditionalServiceDocument>,
    @InjectModel(Product.name)
    private productModel: SoftDeleteModel<ProductDocument>,
    @InjectModel(Client.name)
    private clientModel: SoftDeleteModel<ClientDocument>,
    @InjectModel(AMC.name)
    private amcModel: SoftDeleteModel<AMCDocument>,
  ) {}

  /**
   * Check if a revenue stream should be included based on order type filter
   */
  shouldIncludeStream(
    streamType: 'new' | 'amc' | 'customization' | 'license',
    orderTypes?: string,
  ): boolean {
    if (!orderTypes) return true;
    const types = orderTypes.split(',').map((t) => t.trim().toLowerCase());
    if (types.includes('all')) return true;

    const map: Record<string, string> = {
      new: 'new',
      amc: 'amc',
      customization: 'customization',
      auditor: 'license',
      auditor_license: 'license',
    };
    return types.some((t) => map[t] === streamType);
  }

  /**
   * Date that places a new-sales row (order term / customization / license /
   * additional service) in a period: its invoice_date. Rows not invoiced yet
   * (to_be_created / proforma) that have no invoice_date fall back to the
   * purchase / PO date. Paid / invoice rows never fall back, so revenue stays
   * strictly invoice_date based.
   */
  newSalesRowDate(
    rawStatus: string | undefined,
    invoiceDate: unknown,
    purchaseDate: unknown,
  ): { date: Date; basis: 'invoice' | 'purchase' } | null {
    const invoice = toValidDate(invoiceDate);
    if (invoice) return { date: invoice, basis: 'invoice' };
    if (!rawStatus) return null;
    const status = normalizePaymentStatus(rawStatus);
    if (status !== PAYMENT_STATUS_ENUM.TO_BE_CREATED && status !== PAYMENT_STATUS_ENUM.PROFORMA) return null;
    const purchase = toValidDate(purchaseDate);
    return purchase ? { date: purchase, basis: 'purchase' } : null;
  }

  /**
   * Date that places an AMC payment in a period: its AMC period start
   * (from_date). Exception: an invoice / paid payment whose invoice_date falls
   * in a LATER financial year than its period (e.g. AMC Mar 2026 = FY25-26,
   * invoiced Apr 2026 = FY26-27) is revenue of the invoice FY, placed by its
   * invoice_date. Invoicing later in the same FY, invoicing in advance and
   * proforma / to_be_created payments keep from_date.
   */
  amcRowDate(payment: {
    status?: string;
    from_date?: unknown;
    invoice_date?: unknown;
  }): { date: Date; basis: 'period' | 'invoice' } | null {
    const from = toValidDate(payment?.from_date);
    if (!from) return null;
    const status = payment.status
      ? normalizePaymentStatus(payment.status)
      : undefined;
    if (
      status === PAYMENT_STATUS_ENUM.INVOICE ||
      status === PAYMENT_STATUS_ENUM.PAID
    ) {
      const invoice = toValidDate(payment.invoice_date);
      if (invoice && fiscalYearOf(invoice) > fiscalYearOf(from))
        return { date: invoice, basis: 'invoice' };
    }
    return { date: from, basis: 'period' };
  }

  /**
   * Payment-term rows of standalone customizations and licenses dated in
   * [start, end]: one row per term (items without terms count as one 100% term
   * built from their legacy fields).
   * - invoicedOnly: invoice / paid terms placed by their invoice date (revenue rule).
   * - otherwise: every scheduled term, placed by its invoice date or, for
   *   to_be_created / proforma terms without one, the item's purchase date.
   * Zero-value licenses are skipped (as before).
   */
  async standaloneTermRows(
    start: Date,
    end: Date,
    opts: { invoicedOnly?: boolean; kinds?: Array<'customization' | 'license'> } = {},
  ): Promise<IStandaloneTermRow[]> {
    const kinds = opts.kinds ?? ['customization', 'license'];
    const [customizations, licenses] = await Promise.all([
      kinds.includes('customization')
        ? this.customizationModel
            .find(standaloneTermsDateFilter(start, end, opts.invoicedOnly ? undefined : 'purchased_date'))
            .lean()
        : Promise.resolve([]),
      kinds.includes('license')
        ? this.licenseModel
            .find(standaloneTermsDateFilter(start, end, opts.invoicedOnly ? undefined : 'purchase_date'))
            .lean()
        : Promise.resolve([]),
    ]);

    const rows: IStandaloneTermRow[] = [];
    const collect = (kind: 'customization' | 'license', item: any, base: number, purchaseDate: unknown) => {
      effectivePaymentTerms(item, base).forEach((term, termIndex) => {
        const status = normalizePaymentStatus(term.status || PAYMENT_STATUS_ENUM.TO_BE_CREATED);
        let date: Date | null;
        if (opts.invoicedOnly) {
          if (status !== PAYMENT_STATUS_ENUM.INVOICE && status !== PAYMENT_STATUS_ENUM.PAID) return;
          date = toValidDate(term.invoice_date);
        } else {
          date = this.newSalesRowDate(status, term.invoice_date, purchaseDate)?.date ?? null;
        }
        if (!date || date < start || date > end) return;
        rows.push({ kind, item, term, termIndex, status, date, amount: termAmount(term, base) });
      });
    };
    for (const c of customizations as any[]) collect('customization', c, customizationBaseAmount(c), c.purchased_date);
    for (const l of licenses as any[]) {
      const base = licenseBaseAmount(l);
      if (base === 0) continue;
      collect('license', l, base, l.purchase_date);
    }
    return rows;
  }

  /** client_id of an order (cached per call site). */
  private async clientIdOfOrder(orderId: unknown, cache: Map<string, string | undefined>): Promise<string | undefined> {
    if (!orderId) return undefined;
    const key = String(orderId);
    if (!cache.has(key)) {
      const order = await this.orderModel.findById(key).select('client_id').lean();
      cache.set(key, order?.client_id?.toString());
    }
    return cache.get(key);
  }

  /** Orders that may hold new-sales rows dated in [start, end] (see newSalesRowDate). */
  newSalesOrderFilter(start: Date, end: Date) {
    return {
      deleted: { $ne: true },
      $or: [
        { 'payment_terms.invoice_date': { $gte: start.toISOString(), $lte: end.toISOString() } },
        { purchased_date: { $gte: start, $lte: end } },
      ],
    };
  }

  /** Standalone customizations / licenses / additional services dated in [start, end]. */
  standaloneNewSalesFilter(start: Date, end: Date, purchaseField: 'purchased_date' | 'purchase_date') {
    return {
      deleted: { $ne: true },
      $or: [
        { invoice_date: { $gte: start, $lte: end } },
        { invoice_date: null, [purchaseField]: { $gte: start, $lte: end } },
      ],
    };
  }

  /**
   * Check if an order qualifies as a new sale
   * New Sale = Any new product order (NOT AMC renewal payments)
   */
  isNewSaleOrder(order: any): boolean {
    // An order is a new sale if it has products and is not just an AMC renewal
    // AMC renewals are tracked in AMC.payments, not as new orders
    return order.products && order.products.length > 0;
  }

  /**
   * Calculate total revenue for a new sale order
   * Uses payment_terms with status 'paid' or 'invoice' instead of base_cost
   */
  async calculateNewSaleOrderRevenue(order: any): Promise<number> {
    let totalRevenue = 0;

                                                                                                                                                                                                                                                    // Sum payment_terms where status is 'paid' or 'invoice'
    const revenuePaymentTerms = (order.payment_terms || []).filter(
      (term: any) => term.status === 'paid' || term.status === 'invoice'
    );
    totalRevenue += revenuePaymentTerms.reduce(
      (sum: number, term: any) => sum + (term.calculated_amount || 0),
      0
    );

    return totalRevenue;
  }

  /**
   * Calculate Customization Revenue by period
   * Standalone customizations purchased separately from initial order
   */
  async calculateCustomizationRevenue(
    startDate: Date,
    endDate: Date,
    filter: string = 'monthly',
  ): Promise<Map<string, number>> {
    const revenueByPeriod = new Map<string, number>();
    // One row per invoiced payment term (invoice / paid), by the term's invoice date
    for (const row of await this.standaloneTermRows(startDate, endDate, { invoicedOnly: true, kinds: ['customization'] })) {
      const period = this.getPeriodLabel(row.date, filter);
      revenueByPeriod.set(period, (revenueByPeriod.get(period) || 0) + row.amount);
    }
    return revenueByPeriod;
  }

  /**
   * Calculate License Revenue by period
   * Standalone licenses purchased separately from initial order
   * Revenue = total_license * order.cost_per_license
   */
  async calculateLicenseRevenue(
    startDate: Date,
    endDate: Date,
    filter: string = 'monthly',
  ): Promise<Map<string, number>> {
    const revenueByPeriod = new Map<string, number>();
    // One row per invoiced payment term (invoice / paid), by the term's invoice date
    for (const row of await this.standaloneTermRows(startDate, endDate, { invoicedOnly: true, kinds: ['license'] })) {
      const period = this.getPeriodLabel(row.date, filter);
      revenueByPeriod.set(period, (revenueByPeriod.get(period) || 0) + row.amount);
    }
    return revenueByPeriod;
  }

  /**
   * Calculate Additional Service Revenue by period
   * Standalone additional services purchased separately from initial order
   * Revenue = cost
   */
  async calculateAdditionalServiceRevenue(
    startDate: Date,
    endDate: Date,
    filter: string = 'monthly',
  ): Promise<Map<string, number>> {
    const additionalServices = await this.additionalServiceModel
      .find({
        invoice_date: { $gte: startDate, $lte: endDate },
        deleted: { $ne: true },
      })
      .lean();

    const revenueByPeriod = new Map<string, number>();

    for (const service of additionalServices) {
      if (service.payment_status === 'proforma') continue;
      if (service.payment_status !== 'paid' && service.payment_status !== 'invoice') continue;

      const revenue = service.cost || 0;
      if (revenue === 0) continue;

      const date = service.invoice_date;
      if (!date) continue;

      const period = this.getPeriodLabel(new Date(date), filter);
      revenueByPeriod.set(period, (revenueByPeriod.get(period) || 0) + revenue);
    }

    return revenueByPeriod;
  }


  /**
   * Get date range for a fiscal year (April 1 to March 31)
   */
  getFiscalYearRange(fiscalYearStart: number): { start: Date; end: Date } {
    // Fiscal year starts April 1 of the start year and ends March 31 of the next year
    const start = new Date(fiscalYearStart, 3, 1); // April 1
    const end = new Date(fiscalYearStart + 1, 2, 31, 23, 59, 59); // March 31
    return { start, end };
  }

  /**
   * Get period label based on date and filter type
   */
  getPeriodLabel(date: Date, filter: string): string {
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    switch (filter) {
      case 'monthly': {
        const month = date.getMonth();
        const year = date.getFullYear();
        const fiscalYear = month >= 3 ? year : year - 1;
        const fyLabel = `FY${(fiscalYear % 100).toString().padStart(2, '0')}-${((fiscalYear + 1) % 100).toString().padStart(2, '0')}`;
        return `${monthNames[month]} ${fyLabel}`;
      }
      case 'quarterly': {
        const month = date.getMonth();
        const year = date.getFullYear();
        const fiscalYear = month >= 3 ? year : year - 1;
        const quarter = Math.floor((month + 9) % 12 / 3) + 1;
        const fyLabel = `FY${(fiscalYear % 100).toString().padStart(2, '0')}-${((fiscalYear + 1) % 100).toString().padStart(2, '0')}`;
        return `Q${quarter} ${fyLabel}`;
      }
      case 'half-yearly': {
        const month = date.getMonth();
        const year = date.getFullYear();
        const fiscalYear = month >= 3 ? year : year - 1;
        const fyLabel = `FY${(fiscalYear % 100).toString().padStart(2, '0')}-${((fiscalYear + 1) % 100).toString().padStart(2, '0')}`;
        const half = month >= 3 && month <= 8 ? 'H1' : 'H2';
        return `${half} ${fyLabel}`;
      }
      case 'yearly': {
        const month = date.getMonth();
        const year = date.getFullYear();
        const fiscalYear = month >= 3 ? year : year - 1;
        return `FY${(fiscalYear % 100).toString().padStart(2, '0')}-${((fiscalYear + 1) % 100).toString().padStart(2, '0')}`;
      }
      default:
        return `${monthNames[date.getMonth()]} ${date.getFullYear()}`;
    }
  }

  /**
   * Calculate New Sales Revenue by period
   * Includes: orders, standalone customizations, standalone licenses, additional services
   */
  async calculateNewSalesRevenue(
    startDate: Date,
    endDate: Date,
    filter: string = 'monthly',
  ): Promise<Map<string, number>> {
    const orders = await this.orderModel
      .find({
        'payment_terms.invoice_date': { $gte: startDate.toISOString(), $lte: endDate.toISOString() },
        deleted: { $ne: true },
      })
      .populate('products')
      .lean();

    const revenueByPeriod = new Map<string, number>();

    // FIX 1: Iterate payment_terms directly and group by term.invoice_date
    for (const order of orders) {
      if (this.isNewSaleOrder(order)) {
        for (const term of order.payment_terms || []) {
          if (!term.invoice_date) continue;
          const termInvoiceDate = new Date(term.invoice_date);
          if (termInvoiceDate < startDate || termInvoiceDate > endDate) continue;
          if (term.status === 'proforma') continue;
          if (term.status !== 'paid' && term.status !== 'invoice') continue;

          const revenue = term.calculated_amount || 0;
          const period = this.getPeriodLabel(termInvoiceDate, filter);
          revenueByPeriod.set(period, (revenueByPeriod.get(period) || 0) + revenue);
        }
      }
    }

    // Include standalone customizations
    const customizationRevenue = await this.calculateCustomizationRevenue(startDate, endDate, filter);
    for (const [period, revenue] of customizationRevenue) {
      revenueByPeriod.set(period, (revenueByPeriod.get(period) || 0) + revenue);
    }

    // Include standalone licenses
    const licenseRevenue = await this.calculateLicenseRevenue(startDate, endDate, filter);
    for (const [period, revenue] of licenseRevenue) {
      revenueByPeriod.set(period, (revenueByPeriod.get(period) || 0) + revenue);
    }

    // Include standalone additional services
    const additionalServiceRevenue = await this.calculateAdditionalServiceRevenue(startDate, endDate, filter);
    for (const [period, revenue] of additionalServiceRevenue) {
      revenueByPeriod.set(period, (revenueByPeriod.get(period) || 0) + revenue);
    }

    return revenueByPeriod;
  }

  /**
   * Calculate AMC Revenue by period
   * EXCLUDES first payment (free maintenance period)
   * EXCLUDES payments dated on or after the order's / client's inactive date
   */
  async calculateAMCRevenue(
    startDate: Date,
    endDate: Date,
    filter: string = 'monthly',
  ): Promise<Map<string, number>> {
    const clientInactiveDates = await loadClientInactiveDates(this.clientModel);
    // mongoose-delete overrides find() to auto-exclude deleted docs.
    // Use findWithDeleted() to include soft-deleted AMCs in revenue calculations.
    const amcs = await (this.amcModel as any)
      .findWithDeleted()
      .populate({ path: 'order_id', model: 'Order' })
      .lean();

    const revenueByPeriod = new Map<string, number>();

    for (const amc of amcs) {
      const order = amc.order_id as any;

      // Skip AMCs without order or amc_start_date
      if (!order || !order.amc_start_date) {
        continue;
      }

      // Payments dated on or after the order's / client's inactive date do not count
      const since = inactiveSince(order, clientInactiveDates.get(refKey(amc.client_id)));

      const allPayments = amc.payments || [];

      for (const payment of allPayments) {
        // Only include paid or invoice payments in revenue
        if (payment.status !== PAYMENT_STATUS_ENUM.PAID && payment.status !== PAYMENT_STATUS_ENUM.INVOICE) continue;

        // AMC period start, or invoice date when invoiced in a later FY
        const placed = this.amcRowDate(payment);
        if (!placed || placed.date < startDate || placed.date > endDate) continue;
        if (isInactiveOn(since, placed.date)) continue;

        const revenue = payment.amc_rate_amount || 0;
        const period = this.getPeriodLabel(placed.date, filter);
        revenueByPeriod.set(period, (revenueByPeriod.get(period) || 0) + revenue);
      }
    }

    return revenueByPeriod;
  }

  /**
   * Get all unique periods and sort them
   */
  sortPeriods(periods: string[]): string[] {
    return [...new Set(periods)].sort((a, b) => {
      // Extract fiscal year and period info for sorting
      const fyPattern = /FY(\d{2})-(\d{2})/;
      const aMatch = a.match(fyPattern);
      const bMatch = b.match(fyPattern);

      if (aMatch && bMatch) {
        const aFY = parseInt(aMatch[1]);
        const bFY = parseInt(bMatch[1]);
        if (aFY !== bFY) return aFY - bFY;

        // Same fiscal year - sort by quarter/month
        const getSortOrder = (p: string) => {
          if (p.includes('H1')) return 1;
          if (p.includes('H2')) return 2;
          if (p.includes('Q1')) return 3;
          if (p.includes('Q2')) return 4;
          if (p.includes('Q3')) return 5;
          if (p.includes('Q4')) return 6;

          const months = ['Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec', 'Jan', 'Feb', 'Mar'];
          for (let i = 0; i < months.length; i++) {
            if (p.includes(months[i])) return i + 10;
          }
          return 99;
        };

        return getSortOrder(a) - getSortOrder(b);
      }
      return a.localeCompare(b);
    });
  }

  /**
   * Main Revenue Dashboard endpoint
   */
  async getRevenueDashboard(query: IRevenueDashboardQuery): Promise<IRevenueDashboardResponse> {
    const { filter = 'monthly', year, quarter, startDate, endDate } = query;

    let start: Date;
    let end: Date;

    if (startDate && endDate) {
      start = new Date(startDate);
      end = new Date(endDate);
    } else if (year) {
      const range = this.getFiscalYearRange(year);
      start = range.start;
      end = range.end;

      // Adjust for quarter if specified
      if (quarter) {
        const quarterNum = parseInt(quarter.split(' ')[0].replace('Q', ''));
        switch (quarterNum) {
          case 1: // Apr-Jun
            start = new Date(year, 3, 1);
            end = new Date(year, 5, 30, 23, 59, 59);
            break;
          case 2: // Jul-Sep
            start = new Date(year, 6, 1);
            end = new Date(year, 8, 30, 23, 59, 59);
            break;
          case 3: // Oct-Dec
            start = new Date(year, 9, 1);
            end = new Date(year, 11, 31, 23, 59, 59);
            break;
          case 4: // Jan-Mar
            start = new Date(year + 1, 0, 1);
            end = new Date(year + 1, 2, 31, 23, 59, 59);
            break;
        }
      }
    } else {
      // Default to current fiscal year
      const now = new Date();
      const currentFYStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
      const range = this.getFiscalYearRange(currentFYStart);
      start = range.start;
      end = range.end;
    }

    // Calculate revenues
    const includeNewOrders = this.shouldIncludeStream('new', query.orderTypes);
    const includeAMC = this.shouldIncludeStream('amc', query.orderTypes);

    const newSalesRevenue = includeNewOrders
      ? await this.calculateNewSalesRevenue(start, end, filter)
      : new Map<string, number>();
    const amcRevenue = includeAMC
      ? await this.calculateAMCRevenue(start, end, filter)
      : new Map<string, number>();

    // Combine all periods
    const allPeriods = this.sortPeriods([
      ...newSalesRevenue.keys(),
      ...amcRevenue.keys(),
    ]);

    // Build monthly breakdown
    const monthlyBreakdown: IMonthlyRevenueBreakdown[] = allPeriods.map((period) => {
      const newSales = newSalesRevenue.get(period) || 0;
      const amc = amcRevenue.get(period) || 0;
      return {
        period,
        newSalesRevenue: newSales,
        amcRevenue: amc,
        totalRevenue: newSales + amc,
      };
    });

    // Calculate summary
    const summary = {
      totalNewSalesRevenue: monthlyBreakdown.reduce((sum, m) => sum + m.newSalesRevenue, 0),
      totalAMCRevenue: monthlyBreakdown.reduce((sum, m) => sum + m.amcRevenue, 0),
      grandTotalRevenue: monthlyBreakdown.reduce((sum, m) => sum + m.totalRevenue, 0),
    };

    return {
      summary,
      monthlyBreakdown,
    };
  }

  /**
   * Expected vs Invoiced vs Collected Revenue Report
   *
   * Every payment row is bucketed once (new sales by invoice_date, falling back
   * to the purchase / PO date for to_be_created / proforma rows without one;
   * AMC by amcRowDate: payment from_date, or invoice_date when invoiced in a
   * later FY) and counted cumulatively by status:
   *   expected  = to_be_created + proforma + invoice + paid (everything scheduled)
   *   invoiced  = invoice + paid
   *   collected = paid
   * so collected <= invoiced <= expected for every period.
   */
  async getExpectedVsCollected(query: IExpectedVsCollectedQuery): Promise<IExpectedVsCollectedResponse> {
    const { fiscalYear, filter = 'monthly' } = query;
    const { start, end } = this.getFiscalYearRange(fiscalYear);
    const fyLabel = `FY${(fiscalYear % 100).toString().padStart(2, '0')}-${((fiscalYear + 1) % 100).toString().padStart(2, '0')}`;

    const includeNewOrders = this.shouldIncludeStream('new', query.orderTypes);
    const includeAMC = this.shouldIncludeStream('amc', query.orderTypes);

    // New Sales
    const newSalesByPeriod = new Map<string, IPeriodBreakdown>();
    const newSalesTotals = this.emptyCollectionTotals();

    if (includeNewOrders) {
      const newSalesOrders = await this.orderModel.find(this.newSalesOrderFilter(start, end)).lean();

      // Iterate payment_terms directly; group by invoice_date (PO date for not-yet-invoiced terms)
      for (const order of newSalesOrders) {
        if (!this.isNewSaleOrder(order)) continue;
        for (const term of order.payment_terms || []) {
          const placed = this.newSalesRowDate(term.status, term.invoice_date, order.purchased_date);
          if (!placed || placed.date < start || placed.date > end) continue;
          this.tallyCollection(
            newSalesByPeriod,
            newSalesTotals,
            this.getPeriodLabel(placed.date, filter),
            term.calculated_amount || 0,
            term.status,
          );
        }
      }

      // Standalone customizations + licenses: one row per payment term
      for (const row of await this.standaloneTermRows(start, end)) {
        this.tallyCollection(
          newSalesByPeriod,
          newSalesTotals,
          this.getPeriodLabel(row.date, filter),
          row.amount,
          row.status,
        );
      }

      // Standalone additional services
      const additionalServices = await this.additionalServiceModel
        .find(this.standaloneNewSalesFilter(start, end, 'purchased_date'))
        .lean();
      for (const service of additionalServices) {
        const placed = this.newSalesRowDate(service.payment_status, service.invoice_date, service.purchased_date);
        if (!placed || placed.date < start || placed.date > end) continue;
        const revenue = service.cost || 0;
        if (revenue === 0) continue;
        this.tallyCollection(
          newSalesByPeriod,
          newSalesTotals,
          this.getPeriodLabel(placed.date, filter),
          revenue,
          service.payment_status,
        );
      }
    }

    // AMC
    const amcByPeriod = new Map<string, IPeriodBreakdown>();
    const amcTotals = this.emptyCollectionTotals();

    if (includeAMC) {
      const clientInactiveDates = await loadClientInactiveDates(this.clientModel);
      const amcs = await (this.amcModel as any).findWithDeleted()
        .populate({ path: 'order_id', model: 'Order' })
        .lean();

      for (const amc of amcs) {
        const order = amc.order_id as any;

        // Payments dated on or after the order's / client's inactive date do not count
        const since = inactiveSince(order, clientInactiveDates.get(refKey(amc.client_id)));

        // Include all payments (first payment is now paid AMC, not free period)
        for (const payment of amc.payments || []) {
          const placed = this.amcRowDate(payment);
          if (!placed || placed.date < start || placed.date > end) continue;
          if (isInactiveOn(since, placed.date)) continue;
          this.tallyCollection(
            amcByPeriod,
            amcTotals,
            this.getPeriodLabel(placed.date, filter),
            payment.amc_rate_amount || 0,
            payment.status,
          );
        }
      }
    }

    const toBreakdown = (byPeriod: Map<string, IPeriodBreakdown>) =>
      this.sortPeriods([...byPeriod.keys()]).map((period) => byPeriod.get(period)!);

    return {
      fiscalYear: fyLabel,
      newSales: { ...newSalesTotals, breakdown: toBreakdown(newSalesByPeriod) },
      amc: { ...amcTotals, breakdown: toBreakdown(amcByPeriod) },
      total: {
        expected: newSalesTotals.expected + amcTotals.expected,
        invoiced: newSalesTotals.invoiced + amcTotals.invoiced,
        collected: newSalesTotals.collected + amcTotals.collected,
      },
    };
  }

  private emptyCollectionTotals(): ICollectionTotals {
    return { expected: 0, invoiced: 0, collected: 0 };
  }

  /**
   * Add one payment row to its period bucket and the stream totals.
   * Unknown statuses are ignored; legacy 'pending' counts as to_be_created.
   */
  private tallyCollection(
    byPeriod: Map<string, IPeriodBreakdown>,
    totals: ICollectionTotals,
    period: string,
    amount: number,
    rawStatus?: string,
  ): void {
    if (!rawStatus) return;
    const status = normalizePaymentStatus(rawStatus);
    const isInvoiced = status === PAYMENT_STATUS_ENUM.INVOICE || status === PAYMENT_STATUS_ENUM.PAID;
    const isScheduled =
      isInvoiced || status === PAYMENT_STATUS_ENUM.TO_BE_CREATED || status === PAYMENT_STATUS_ENUM.PROFORMA;
    if (!isScheduled) return;

    const row = byPeriod.get(period) ?? { period, expected: 0, invoiced: 0, collected: 0 };
    row.expected += amount;
    totals.expected += amount;
    if (isInvoiced) {
      row.invoiced += amount;
      totals.invoiced += amount;
    }
    if (status === PAYMENT_STATUS_ENUM.PAID) {
      row.collected += amount;
      totals.collected += amount;
    }
    byPeriod.set(period, row);
  }

  /**
   * Calculate collected amount from payment terms
   * Includes both 'paid' and 'invoice' status
   */
  private calculateCollectedFromPaymentTerms(paymentTerms: any[]): number {
    return paymentTerms
      .filter((term) => term.status === 'paid' || term.status === 'invoice')
      .reduce((sum, term) => sum + (term.calculated_amount || 0), 0);
  }

  /**
   * Monthly Revenue Breakdown (Drill-down)
   */
  async getMonthlyBreakdown(query: IMonthlyBreakdownQuery): Promise<IMonthlyBreakdown> {
    const { year, month } = query;

    // Create date range for the month
    const start = new Date(year, month - 1, 1);
    const end = new Date(year, month, 0, 23, 59, 59);

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const fiscalYear = month >= 4 ? year : year - 1;
    const fyLabel = `FY${(fiscalYear % 100).toString().padStart(2, '0')}-${((fiscalYear + 1) % 100).toString().padStart(2, '0')}`;
    const period = `${monthNames[month - 1]} ${fyLabel}`;

    // New Sales Details
    const orders = await this.orderModel
      .find({
        'payment_terms.invoice_date': { $gte: start.toISOString(), $lte: end.toISOString() },
        deleted: { $ne: true },
      })
      .populate('client_id')
      .populate('products')
      .lean();

    const newSalesDetails: IMonthlyBreakdownDetail[] = [];
    let newSalesTotal = 0;

    for (const order of orders) {
      if (this.isNewSaleOrder(order)) {
        const client = order.client_id as any;
        let products = order.products as any[];

        // Handle case where products might be stored as strings instead of ObjectIds
        // If populate didn't work (products are still IDs), fetch them manually
        if (products && products.length > 0 && typeof products[0] === 'string') {
          const productIds = products.map((id: string) => {
            try {
              return new Types.ObjectId(id);
            } catch {
              return id;
            }
          });
          products = await this.productModel.find({
            _id: { $in: productIds },
            deleted: { $ne: true },
          }).lean();
        }

        // Iterate payment_terms directly instead of calculateNewSaleOrderRevenue
        for (const term of order.payment_terms || []) {
          if (!term.invoice_date) continue;
          const termInvoiceDate = new Date(term.invoice_date);
          if (termInvoiceDate < start || termInvoiceDate > end) continue;
          if (term.status === 'proforma') continue;
          if (term.status !== 'paid' && term.status !== 'invoice') continue;

          const revenue = term.calculated_amount || 0;
          newSalesTotal += revenue;

          newSalesDetails.push({
            orderId: order._id.toString(),
            clientName: client?.name || 'Unknown',
            productName: products?.map((p) => p?.name).filter(Boolean).join(', ') || 'N/A',
            amount: revenue,
            status: term.status || 'unknown',
            date: term.invoice_date,
          });
        }
      }
    }

    // Standalone customizations + licenses: one row per invoiced payment term
    for (const row of await this.standaloneTermRows(start, end, { invoicedOnly: true })) {
      newSalesTotal += row.amount;
      const order = await this.orderModel.findById(row.item.order_id).select('client_id').populate('client_id').lean();
      const client = order?.client_id as any;
      const label =
        row.kind === 'customization'
          ? row.item.title || 'Customization'
          : `License (${row.item.total_license})`;
      newSalesDetails.push({
        orderId: row.item._id.toString(),
        clientName: client?.name || 'Unknown',
        productName: row.term.name ? `${label} · ${row.term.name}` : label,
        amount: row.amount,
        status: row.status,
        date: row.date,
      });
    }

    // Include standalone additional services
    const additionalServices = await this.additionalServiceModel
      .find({
        invoice_date: { $gte: start, $lte: end },
        deleted: { $ne: true },
      })
      .lean();
    for (const service of additionalServices) {
      if (service.payment_status === 'proforma') continue;
      if (service.payment_status !== 'paid' && service.payment_status !== 'invoice') continue;
      const revenue = service.cost || 0;
      if (revenue === 0) continue;
      newSalesTotal += revenue;
      const order = await this.orderModel.findById(service.order_id).select('client_id').lean();
      const client = order?.client_id as any;
      newSalesDetails.push({
        orderId: service._id.toString(),
        clientName: client?.name || 'Unknown',
        productName: service.name || 'Additional Service',
        amount: revenue,
        status: service.payment_status || 'unknown',
        date: service.invoice_date,
      });
    }

    // AMC Details
    const clientInactiveDates = await loadClientInactiveDates(this.clientModel);
    const amcs = await (this.amcModel as any).findWithDeleted()
      .populate('client_id')
      .populate({ path: 'order_id', model: 'Order' })
      .lean();

    const amcDetails: IMonthlyBreakdownDetail[] = [];
    let amcTotal = 0;

    for (const amc of amcs) {
      const order = amc.order_id as any;

      // Payments dated on or after the order's / client's inactive date do not count
      const since = inactiveSince(order, clientInactiveDates.get(refKey(amc.client_id)));

      // Include all payments (first payment is now paid AMC, not free period)
      const allPayments = amc.payments || [];

      for (const payment of allPayments) {
        // Only include paid or invoice payments in revenue
        if (payment.status !== PAYMENT_STATUS_ENUM.PAID && payment.status !== PAYMENT_STATUS_ENUM.INVOICE) continue;

        // AMC period start, or invoice date when invoiced in a later FY
        const placed = this.amcRowDate(payment);
        if (placed && placed.date >= start && placed.date <= end && !isInactiveOn(since, placed.date)) {
          const revenue = payment.amc_rate_amount || 0;
          amcTotal += revenue;

          const client = amc.client_id as any;

          amcDetails.push({
            orderId: amc.order_id?.toString() || amc._id.toString(),
            clientName: client?.name || 'Unknown',
            productName: 'AMC',
            amount: revenue,
            status: payment.status || 'unknown',
            date: placed.date,
          });
        }
      }
    }

    return {
      period,
      newSales: {
        total: newSalesTotal,
        details: newSalesDetails,
      },
      amc: {
        total: amcTotal,
        details: amcDetails,
      },
    };
  }

  // ==================== CLIENT HEALTH & RETENTION DASHBOARD METHODS ====================

  /**
   * Who counts as an active client in a financial year: the single definition
   * behind the Client Health card and its drill-down table.
   *  - Clients are the non-deleted clients that are not parent companies.
   *  - Active = an order payment term invoiced in the FY, or a non-proforma AMC
   *    payment placed in the FY (to_be_created rows count: the AMC is running).
   *  - Rows dated on or after the order's / client's inactive date do not count.
   * activeIds only holds ids of the listed clients, so Active can never exceed
   * Total. listedIds is the set of those listed client ids (the card's overdue
   * counts use it too). The AMCs and client Inactive Dates are returned for the
   * card's other metrics so they are loaded once.
   */
  async getClientActivity(fiscalYear: number): Promise<{
    clients: any[];
    activeIds: Set<string>;
    listedIds: Set<string>;
    amcs: any[];
    clientInactiveDates: Map<string, Date>;
  }> {
    const { start, end } = this.getFiscalYearRange(fiscalYear);

    const allClients = await this.clientModel.find({ deleted: { $ne: true } }).lean();
    const clients = allClients.filter((c: any) => c.is_parent_company !== true);
    const clientInactiveDates = clientInactiveDatesOf(allClients);

    const ordersInFY = await this.orderModel
      .find({
        'payment_terms.invoice_date': { $gte: start.toISOString(), $lte: end.toISOString() },
        deleted: { $ne: true },
      })
      .lean();
    const amcs = await (this.amcModel as any).findWithDeleted()
      .populate({ path: 'order_id', model: 'Order' })
      .lean();

    const active = new Set<string>();

    for (const order of ordersInFY) {
      const clientId = order.client_id?.toString();
      if (!clientId) continue;
      const since = inactiveSince(order, clientInactiveDates.get(clientId));
      const invoicedInFY = (order.payment_terms || []).some((term: any) => {
        const invoiceDate = toValidDate(term.invoice_date);
        return !!invoiceDate && invoiceDate >= start && invoiceDate <= end && !isInactiveOn(since, invoiceDate);
      });
      if (invoicedInFY) active.add(clientId);
    }

    for (const amc of amcs) {
      const clientId = amc.client_id?.toString();
      if (!clientId) continue;
      const since = inactiveSince(amc.order_id, clientInactiveDates.get(clientId));
      const paidInFY = (amc.payments || []).some((payment: any) => {
        if (payment.status === 'proforma') return false;
        const placed = this.amcRowDate(payment);
        return !!placed && placed.date >= start && placed.date <= end && !isInactiveOn(since, placed.date);
      });
      if (paidInFY) active.add(clientId);
    }

    const listedIds = new Set(clients.map((c: any) => String(c._id)));
    const activeIds = new Set([...active].filter((id) => listedIds.has(id)));
    return { clients, activeIds, listedIds, amcs, clientInactiveDates };
  }

  /**
   * Get Client Health Metrics
   */
  async getClientHealthMetrics(fiscalYear: number): Promise<IClientHealthMetrics> {
    const { start, end } = this.getFiscalYearRange(fiscalYear);
    const { clients, activeIds, listedIds, amcs, clientInactiveDates } = await this.getClientActivity(fiscalYear);

    const totalClients = clients.length;
    const activeClients = activeIds.size;
    const inactiveClients = totalClients - activeClients;
    const activePercentage = totalClients > 0 ? (activeClients / totalClients) * 100 : 0;

    // Calculate overdue payments from orders (payment_terms with status 'to_be_created')
    const allOrders = await this.orderModel.find({ deleted: { $ne: true } }).lean();
    const now = new Date();
    const overdue30Days: Set<string> = new Set();
    const overdue60Days: Set<string> = new Set();
    const overdue90Days: Set<string> = new Set();

    for (const order of allOrders) {
      const clientId = order.client_id?.toString();
      // Only listed clients (non-deleted, non-parent) count, like Total / Active
      if (!clientId || !listedIds.has(clientId)) continue;
      const since = inactiveSince(order, clientInactiveDates.get(clientId));

      for (const term of order.payment_terms || []) {
        if (term.status !== 'paid' && term.invoice_date) {
          const invoiceDate = new Date(term.invoice_date);
          if (isInactiveOn(since, invoiceDate)) continue;
          const daysOverdue = Math.floor((now.getTime() - invoiceDate.getTime()) / (1000 * 60 * 60 * 24));

          if (daysOverdue > 90) {
            overdue90Days.add(clientId);
          } else if (daysOverdue > 60) {
            overdue60Days.add(clientId);
          } else if (daysOverdue > 30) {
            overdue30Days.add(clientId);
          }
        }
      }
    }

    // AMC overdue payments
    for (const amc of amcs) {
      const clientId = amc.client_id?.toString();
      if (!clientId || !listedIds.has(clientId)) continue;
      const since = inactiveSince(amc.order_id, clientInactiveDates.get(clientId));

      const allPayments = amc.payments || [];
      for (const payment of allPayments) {
        if (payment.status === 'proforma') continue;
        if (payment.status !== 'paid' && payment.invoice_date) {
          const invoiceDate = new Date(payment.invoice_date);
          if (isInactiveOn(since, invoiceDate)) continue;
          const daysOverdue = Math.floor((now.getTime() - invoiceDate.getTime()) / (1000 * 60 * 60 * 24));

          if (daysOverdue > 90) {
            overdue90Days.add(clientId);
          } else if (daysOverdue > 60) {
            overdue60Days.add(clientId);
          } else if (daysOverdue > 30) {
            overdue30Days.add(clientId);
          }
        }
      }
    }

    // Calculate AMC renewal rate
    // AMCs with subsequent payments after period end (renewed)
    let totalAMCsDue = 0;
    let renewedAMCs = 0;

    for (const amc of amcs) {
      const since = inactiveSince(amc.order_id, clientInactiveDates.get(amc.client_id?.toString()));

      const payments = amc.payments || [];
      if (payments.length <= 0) continue;

      // Find payments that ended before or during the FY
      const allPayments = payments;
      for (let i = 0; i < allPayments.length; i++) {
        const payment = allPayments[i];
        if (payment.status === 'proforma') continue;
        if (isInactiveOn(since, payment.from_date)) continue;
        const paymentEndDate = new Date(payment.to_date);

        // If this payment period ended within the FY
        if (paymentEndDate >= start && paymentEndDate <= end) {
          totalAMCsDue++;
          // Check if there's a subsequent payment (renewal)
          if (i + 1 < allPayments.length) {
            renewedAMCs++;
          }
        }
      }
    }

    const amcRenewalRate = totalAMCsDue > 0 ? (renewedAMCs / totalAMCsDue) * 100 : 100;

    return {
      totalClients,
      activeClients,
      inactiveClients,
      activePercentage,
      overdueClients: {
        over30Days: overdue30Days.size - overdue60Days.size,
        over60Days: overdue60Days.size - overdue90Days.size,
        over90Days: overdue90Days.size,
      },
      amcRenewalRate,
    };
  }

  /**
   * Get Top and At-Risk Performers
   */
  async getTopPerformers(fiscalYear: number, limit: number = 5): Promise<ITopPerformersResponse> {
    const { start, end } = this.getFiscalYearRange(fiscalYear);
    const prevFYStart = fiscalYear - 1;
    const { start: prevStart, end: prevEnd } = this.getFiscalYearRange(prevFYStart);

    // Get all clients
    const clients = await this.clientModel.find({ deleted: { $ne: true } }).lean();
    const clientMap = new Map(clients.map((c) => [c._id.toString(), c]));

    // Calculate current FY revenue by client
    const currentFYRevenue = new Map<string, { newSales: number; amc: number; orderCount: number }>();

    // FIX 4: New sales revenue - iterate payment_terms directly instead of calculateNewSaleOrderRevenue
    const orders = await this.orderModel
      .find({
        'payment_terms.invoice_date': { $gte: start.toISOString(), $lte: end.toISOString() },
        deleted: { $ne: true },
      })
      .lean();

    for (const order of orders) {
      const clientId = order.client_id?.toString();
      if (!clientId) continue;

      if (this.isNewSaleOrder(order)) {
        for (const term of order.payment_terms || []) {
          if (!term.invoice_date) continue;
          const termInvoiceDate = new Date(term.invoice_date);
          if (termInvoiceDate < start || termInvoiceDate > end) continue;
          if (term.status === 'proforma') continue;
          if (term.status !== 'paid' && term.status !== 'invoice') continue;

          const revenue = term.calculated_amount || 0;
          const existing = currentFYRevenue.get(clientId) || { newSales: 0, amc: 0, orderCount: 0 };
          existing.newSales += revenue;
          existing.orderCount++;
          currentFYRevenue.set(clientId, existing);
        }
      }
    }

    // Standalone customizations + licenses: one row per invoiced payment term
    // (orderCount counts each item once, however many terms it has)
    const clientCacheCur = new Map<string, string | undefined>();
    const countedItems = new Set<string>();
    for (const row of await this.standaloneTermRows(start, end, { invoicedOnly: true })) {
      const clientId = await this.clientIdOfOrder(row.item.order_id, clientCacheCur);
      if (!clientId) continue;
      const existing = currentFYRevenue.get(clientId) || { newSales: 0, amc: 0, orderCount: 0 };
      existing.newSales += row.amount;
      const itemKey = `${row.kind}:${row.item._id}`;
      if (!countedItems.has(itemKey)) {
        countedItems.add(itemKey);
        existing.orderCount++;
      }
      currentFYRevenue.set(clientId, existing);
    }

    // Include additional services
    const additionalServices = await this.additionalServiceModel
      .find({
        invoice_date: { $gte: start, $lte: end },
        deleted: { $ne: true },
      })
      .lean();
    for (const service of additionalServices) {
      if (service.payment_status === 'proforma') continue;
      if (service.payment_status !== 'paid' && service.payment_status !== 'invoice') continue;
      const order = await this.orderModel.findById(service.order_id).select('client_id').lean();
      const clientId = order?.client_id?.toString();
      if (!clientId) continue;
      const revenue = service.cost || 0;
      const existing = currentFYRevenue.get(clientId) || { newSales: 0, amc: 0, orderCount: 0 };
      existing.newSales += revenue;
      existing.orderCount++;
      currentFYRevenue.set(clientId, existing);
    }

    // AMC revenue
    const clientInactiveDates = clientInactiveDatesOf(clients);
    const amcs = await (this.amcModel as any).findWithDeleted()
      .populate({ path: 'order_id', model: 'Order' })
      .lean();
    for (const amc of amcs) {
      const clientId = amc.client_id?.toString();
      if (!clientId) continue;

      const order = amc.order_id as any;
      // Payments dated on or after the order's / client's inactive date do not count
      const since = inactiveSince(order, clientInactiveDates.get(clientId));

      const allPayments = amc.payments || [];
      for (const payment of allPayments) {
        // Only include paid or invoice payments in revenue
        if (payment.status !== PAYMENT_STATUS_ENUM.PAID && payment.status !== PAYMENT_STATUS_ENUM.INVOICE) continue;

        const placed = this.amcRowDate(payment);
        if (placed && placed.date >= start && placed.date <= end && !isInactiveOn(since, placed.date)) {
          const revenue = payment.amc_rate_amount || 0;
          const existing = currentFYRevenue.get(clientId) || { newSales: 0, amc: 0, orderCount: 0 };
          existing.amc += revenue;
          currentFYRevenue.set(clientId, existing);
        }
      }
    }

    // Calculate previous FY revenue by client
    const prevFYRevenue = new Map<string, number>();

    const prevOrders = await this.orderModel
      .find({
        'payment_terms.invoice_date': { $gte: prevStart.toISOString(), $lte: prevEnd.toISOString() },
        deleted: { $ne: true },
      })
      .lean();

    // FIX 4 continued: Previous FY new sales - iterate payment_terms directly
    for (const order of prevOrders) {
      const clientId = order.client_id?.toString();
      if (!clientId) continue;

      if (this.isNewSaleOrder(order)) {
        for (const term of order.payment_terms || []) {
          if (!term.invoice_date) continue;
          const termInvoiceDate = new Date(term.invoice_date);
          if (termInvoiceDate < prevStart || termInvoiceDate > prevEnd) continue;
          if (term.status === 'proforma') continue;
          if (term.status !== 'paid' && term.status !== 'invoice') continue;

          const revenue = term.calculated_amount || 0;
          prevFYRevenue.set(clientId, (prevFYRevenue.get(clientId) || 0) + revenue);
        }
      }
    }

    // Standalone customizations + licenses for previous FY: one row per invoiced payment term
    const clientCachePrev = new Map<string, string | undefined>();
    for (const row of await this.standaloneTermRows(prevStart, prevEnd, { invoicedOnly: true })) {
      const clientId = await this.clientIdOfOrder(row.item.order_id, clientCachePrev);
      if (!clientId) continue;
      prevFYRevenue.set(clientId, (prevFYRevenue.get(clientId) || 0) + row.amount);
    }

    // Include additional services for previous FY
    const prevAdditionalServices = await this.additionalServiceModel
      .find({
        invoice_date: { $gte: prevStart, $lte: prevEnd },
        deleted: { $ne: true },
      })
      .lean();
    for (const service of prevAdditionalServices) {
      if (service.payment_status === 'proforma') continue;
      if (service.payment_status !== 'paid' && service.payment_status !== 'invoice') continue;
      const order = await this.orderModel.findById(service.order_id).select('client_id').lean();
      const clientId = order?.client_id?.toString();
      if (!clientId) continue;
      prevFYRevenue.set(clientId, (prevFYRevenue.get(clientId) || 0) + (service.cost || 0));
    }

    for (const amc of amcs) {
      const clientId = amc.client_id?.toString();
      if (!clientId) continue;

      const order = amc.order_id as any;
      // Payments dated on or after the order's / client's inactive date do not count
      const since = inactiveSince(order, clientInactiveDates.get(clientId));

      const allPayments = amc.payments || [];
      for (const payment of allPayments) {
        // Only include paid or invoice payments in revenue
        if (payment.status !== PAYMENT_STATUS_ENUM.PAID && payment.status !== PAYMENT_STATUS_ENUM.INVOICE) continue;

        const placed = this.amcRowDate(payment);
        if (placed && placed.date >= prevStart && placed.date <= prevEnd && !isInactiveOn(since, placed.date)) {
          const revenue = payment.amc_rate_amount || 0;
          prevFYRevenue.set(clientId, (prevFYRevenue.get(clientId) || 0) + revenue);
        }
      }
    }

    // Build client revenue data
    const clientRevenueData: IClientRevenueData[] = [];

    for (const [clientId, revenue] of currentFYRevenue) {
      const client = clientMap.get(clientId);
      if (!client) continue;

      const totalRevenue = revenue.newSales + revenue.amc;
      const prevRevenue = prevFYRevenue.get(clientId) || 0;

      let trend: 'up' | 'down' | 'stable' = 'stable';
      let trendPercentage = 0;

      if (prevRevenue > 0) {
        trendPercentage = ((totalRevenue - prevRevenue) / prevRevenue) * 100;
        if (trendPercentage > 5) trend = 'up';
        else if (trendPercentage < -5) trend = 'down';
      } else if (totalRevenue > 0) {
        trend = 'up';
        trendPercentage = 100;
      }

      // Determine if at-risk
      const riskFactors: string[] = [];

      if (trend === 'down' && trendPercentage < -20) {
        riskFactors.push('Revenue declining >20%');
      }

      // Check for late payments (overdue > 60 days)
      const clientOrders = await this.orderModel.find({ client_id: clientId, deleted: { $ne: true } }).lean();
      const now = new Date();
      let hasLatePayment = false;

      for (const order of clientOrders) {
        for (const term of order.payment_terms || []) {
          if (term.status !== 'paid' && term.invoice_date) {
            const invoiceDate = new Date(term.invoice_date);
            const daysOverdue = Math.floor((now.getTime() - invoiceDate.getTime()) / (1000 * 60 * 60 * 24));
            if (daysOverdue > 60) {
              hasLatePayment = true;
              break;
            }
          }
        }
        if (hasLatePayment) break;
      }

      // Check AMC late payments
      if (!hasLatePayment) {
        const clientAMCs = await (this.amcModel as any).findWithDeleted({ client_id: clientId }).lean();
        for (const amc of clientAMCs) {
          const allPayments = amc.payments || [];
          for (const payment of allPayments) {
            if (payment.status === 'proforma') continue;
            if (payment.status !== 'paid' && payment.invoice_date) {
              const invoiceDate = new Date(payment.invoice_date);
              const daysOverdue = Math.floor((now.getTime() - invoiceDate.getTime()) / (1000 * 60 * 60 * 24));
              if (daysOverdue > 60) {
                hasLatePayment = true;
                break;
              }
            }
          }
          if (hasLatePayment) break;
        }
      }

      if (hasLatePayment) {
        riskFactors.push('Late payments >60 days');
      }

      // Check inactivity (no orders/payments in 6+ months)
      const sixMonthsAgo = new Date();
      sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

      let hasRecentActivity = false;

      for (const order of clientOrders) {
        for (const term of order.payment_terms || []) {
          if (!term.invoice_date) continue;
          if (new Date(term.invoice_date) >= sixMonthsAgo) {
            hasRecentActivity = true;
            break;
          }
        }
        if (hasRecentActivity) break;
      }

      if (!hasRecentActivity) {
        const clientAMCs = await (this.amcModel as any).findWithDeleted({ client_id: clientId }).lean();
        for (const amc of clientAMCs) {
          const allPayments = amc.payments || [];
          for (const payment of allPayments) {
            if (payment.status === 'proforma') continue;
            if (new Date(payment.from_date) >= sixMonthsAgo) {
              hasRecentActivity = true;
              break;
            }
          }
          if (hasRecentActivity) break;
        }
      }

      if (!hasRecentActivity) {
        riskFactors.push('No activity in 6+ months');
      }

      clientRevenueData.push({
        clientId,
        clientName: client.name || 'Unknown',
        industry: client.industry || 'Unknown',
        totalRevenue,
        newSalesRevenue: revenue.newSales,
        amcRevenue: revenue.amc,
        orderCount: revenue.orderCount,
        trend,
        trendPercentage,
        isAtRisk: riskFactors.length > 0,
        riskFactors,
      });
    }

    // Sort by revenue for top performers
    const topClients = [...clientRevenueData]
      .sort((a, b) => b.totalRevenue - a.totalRevenue)
      .slice(0, limit);

    // Get at-risk clients
    const atRiskClients = clientRevenueData
      .filter((c) => c.isAtRisk)
      .sort((a, b) => b.totalRevenue - a.totalRevenue);

    return {
      topClients,
      atRiskClients,
    };
  }

  /**
   * Get Client Concentration Risk
   */
  async getClientConcentrationRisk(fiscalYear: number): Promise<IClientConcentrationRisk> {
    const { start, end } = this.getFiscalYearRange(fiscalYear);

    // Get all clients
    const clients = await this.clientModel.find({ deleted: { $ne: true } }).lean();
    const clientMap = new Map(clients.map((c) => [c._id.toString(), c]));

    // Calculate revenue by client
    const clientRevenue = new Map<string, number>();

    // FIX 5: New sales - iterate payment_terms directly instead of calculateNewSaleOrderRevenue
    const orders = await this.orderModel
      .find({
        'payment_terms.invoice_date': { $gte: start.toISOString(), $lte: end.toISOString() },
        deleted: { $ne: true },
      })
      .lean();

    for (const order of orders) {
      const clientId = order.client_id?.toString();
      if (!clientId) continue;

      if (this.isNewSaleOrder(order)) {
        for (const term of order.payment_terms || []) {
          if (!term.invoice_date) continue;
          const termInvoiceDate = new Date(term.invoice_date);
          if (termInvoiceDate < start || termInvoiceDate > end) continue;
          if (term.status === 'proforma') continue;
          if (term.status !== 'paid' && term.status !== 'invoice') continue;

          const revenue = term.calculated_amount || 0;
          clientRevenue.set(clientId, (clientRevenue.get(clientId) || 0) + revenue);
        }
      }
    }

    // Standalone customizations + licenses: one row per invoiced payment term
    const clientCacheCR = new Map<string, string | undefined>();
    for (const row of await this.standaloneTermRows(start, end, { invoicedOnly: true })) {
      const clientId = await this.clientIdOfOrder(row.item.order_id, clientCacheCR);
      if (!clientId) continue;
      clientRevenue.set(clientId, (clientRevenue.get(clientId) || 0) + row.amount);
    }

    // Include additional services
    const additionalServices = await this.additionalServiceModel
      .find({
        invoice_date: { $gte: start, $lte: end },
        deleted: { $ne: true },
      })
      .lean();
    for (const service of additionalServices) {
      if (service.payment_status === 'proforma') continue;
      if (service.payment_status !== 'paid' && service.payment_status !== 'invoice') continue;
      const order = await this.orderModel.findById(service.order_id).select('client_id').lean();
      const clientId = order?.client_id?.toString();
      if (!clientId) continue;
      clientRevenue.set(clientId, (clientRevenue.get(clientId) || 0) + (service.cost || 0));
    }

    // AMC
    const clientInactiveDates = clientInactiveDatesOf(clients);
    const amcs = await (this.amcModel as any).findWithDeleted()
      .populate({ path: 'order_id', model: 'Order' })
      .lean();
    for (const amc of amcs) {
      const clientId = amc.client_id?.toString();
      if (!clientId) continue;

      const order = amc.order_id as any;
      // Payments dated on or after the order's / client's inactive date do not count
      const since = inactiveSince(order, clientInactiveDates.get(clientId));

      const allPayments = amc.payments || [];
      for (const payment of allPayments) {
        // Only include paid or invoice payments in revenue
        if (payment.status !== PAYMENT_STATUS_ENUM.PAID && payment.status !== PAYMENT_STATUS_ENUM.INVOICE) continue;

        const placed = this.amcRowDate(payment);
        if (placed && placed.date >= start && placed.date <= end && !isInactiveOn(since, placed.date)) {
          const revenue = payment.amc_rate_amount || 0;
          clientRevenue.set(clientId, (clientRevenue.get(clientId) || 0) + revenue);
        }
      }
    }

    // Calculate total revenue
    const totalRevenue = Array.from(clientRevenue.values()).reduce((sum, r) => sum + r, 0);

    // Sort clients by revenue
    const sortedClients = Array.from(clientRevenue.entries())
      .sort((a, b) => b[1] - a[1]);

    // Top 10 revenue
    const top10ClientsRevenue = sortedClients
      .slice(0, 10)
      .reduce((sum, [, r]) => sum + r, 0);

    const top10Percentage = totalRevenue > 0 ? (top10ClientsRevenue / totalRevenue) * 100 : 0;

    // Calculate Herfindahl-Hirschman Index (HHI)
    let hhi = 0;
    for (const [, revenue] of sortedClients) {
      const marketShare = totalRevenue > 0 ? (revenue / totalRevenue) * 100 : 0;
      hhi += marketShare * marketShare;
    }

    // Determine risk level based on HHI
    let riskLevel: 'low' | 'medium' | 'high' = 'low';
    if (hhi > 2500) {
      riskLevel = 'high';
    } else if (hhi > 1500) {
      riskLevel = 'medium';
    }

    // Calculate industry diversification
    const industryRevenue = new Map<string, number>();
    const industryClientCount = new Map<string, number>();

    for (const [clientId, revenue] of clientRevenue) {
      const client = clientMap.get(clientId);
      const industry = client?.industry || 'Unknown';

      industryRevenue.set(industry, (industryRevenue.get(industry) || 0) + revenue);
      industryClientCount.set(industry, (industryClientCount.get(industry) || 0) + 1);
    }

    const industryDiversification: IIndustryBreakdown[] = Array.from(industryRevenue.entries())
      .map(([industry, revenue]) => ({
        industry,
        clientCount: industryClientCount.get(industry) || 0,
        totalRevenue: revenue,
        percentage: totalRevenue > 0 ? (revenue / totalRevenue) * 100 : 0,
      }))
      .sort((a, b) => b.totalRevenue - a.totalRevenue);

    return {
      totalRevenue,
      top10ClientsRevenue,
      top10Percentage,
      herfindahlIndex: hhi,
      riskLevel,
      industryDiversification,
    };
  }

  /**
   * Get Client Health Dashboard (combined)
   */
  async getClientHealthDashboard(fiscalYear: number): Promise<IClientHealthDashboardResponse> {
    const fyLabel = `FY${(fiscalYear % 100).toString().padStart(2, '0')}-${((fiscalYear + 1) % 100).toString().padStart(2, '0')}`;

    const [healthMetrics, topPerformers, concentrationRisk] = await Promise.all([
      this.getClientHealthMetrics(fiscalYear),
      this.getTopPerformers(fiscalYear),
      this.getClientConcentrationRisk(fiscalYear),
    ]);

    return {
      healthMetrics,
      topPerformers,
      concentrationRisk,
      fiscalYear: fyLabel,
    };
  }

  /**
   * Get per-client revenue breakdown for a fiscal year.
   *
   * Mirrors the rules used by calculateNewSalesRevenue + calculateAMCRevenue so the
   * grand totals on this sheet reconcile with the Revenue Dashboard KPIs:
   *   - New sales: skip proforma; accept payment_terms with status 'paid' or 'invoice'.
   *   - AMC: skip proforma; payments are eligible when amcRowDate (payment.from_date,
   *     or invoice_date when invoiced in a later FY) falls inside the FY range.
   * Only clients with non-zero revenue in the selected FY are returned.
   */
  async getClientWiseRevenueBreakdown(
    fiscalYear: number,
    orderTypes?: string,
  ): Promise<IClientWiseRevenueResponse> {
    const { start, end } = this.getFiscalYearRange(fiscalYear);
    const includeNew = this.shouldIncludeStream('new', orderTypes);
    const includeAMC = this.shouldIncludeStream('amc', orderTypes);

    const clients = await this.clientModel.find({ deleted: { $ne: true } }).lean();
    const clientMap = new Map(clients.map((c) => [c._id.toString(), c]));

    const perClient = new Map<string, { newSales: number; amc: number }>();

    if (includeNew) {
      const orders = await this.orderModel
        .find({
          'payment_terms.invoice_date': { $gte: start.toISOString(), $lte: end.toISOString() },
          deleted: { $ne: true },
        })
        .lean();

      for (const order of orders) {
        const clientId = order.client_id?.toString();
        if (!clientId) continue;
        if (!this.isNewSaleOrder(order)) continue;

        for (const term of order.payment_terms || []) {
          if (!term.invoice_date) continue;
          const termInvoiceDate = new Date(term.invoice_date);
          if (termInvoiceDate < start || termInvoiceDate > end) continue;
          if (term.status === 'proforma') continue;
          if (term.status !== 'paid' && term.status !== 'invoice') continue;

          const revenue = term.calculated_amount || 0;
          const existing = perClient.get(clientId) || { newSales: 0, amc: 0 };
          existing.newSales += revenue;
          perClient.set(clientId, existing);
        }
      }

      // Standalone customizations + licenses: one row per invoiced payment term
      const clientCacheCW = new Map<string, string | undefined>();
      for (const row of await this.standaloneTermRows(start, end, { invoicedOnly: true })) {
        const clientId = await this.clientIdOfOrder(row.item.order_id, clientCacheCW);
        if (!clientId) continue;
        const existing = perClient.get(clientId) || { newSales: 0, amc: 0 };
        existing.newSales += row.amount;
        perClient.set(clientId, existing);
      }

      // Include additional services
      const additionalServices = await this.additionalServiceModel
        .find({
          invoice_date: { $gte: start, $lte: end },
          deleted: { $ne: true },
        })
        .lean();
      for (const service of additionalServices) {
        if (service.payment_status === 'proforma') continue;
        if (service.payment_status !== 'paid' && service.payment_status !== 'invoice') continue;
        const order = await this.orderModel.findById(service.order_id).select('client_id').lean();
        const clientId = order?.client_id?.toString();
        if (!clientId) continue;
        const existing = perClient.get(clientId) || { newSales: 0, amc: 0 };
        existing.newSales += service.cost || 0;
        perClient.set(clientId, existing);
      }
    }

    if (includeAMC) {
      const clientInactiveDates = clientInactiveDatesOf(clients);
      const amcs = await (this.amcModel as any)
        .findWithDeleted()
        .populate({ path: 'order_id', model: 'Order' })
        .lean();

      for (const amc of amcs) {
        const clientId = amc.client_id?.toString();
        if (!clientId) continue;

        const order = amc.order_id as any;
        // Payments dated on or after the order's / client's inactive date do not count
        const since = inactiveSince(order, clientInactiveDates.get(clientId));

        for (const payment of amc.payments || []) {
          // Only include paid or invoice payments in revenue
          if (payment.status !== PAYMENT_STATUS_ENUM.PAID && payment.status !== PAYMENT_STATUS_ENUM.INVOICE) continue;
          const placed = this.amcRowDate(payment);
          if (!placed || placed.date < start || placed.date > end) continue;
          if (isInactiveOn(since, placed.date)) continue;

          const revenue = payment.amc_rate_amount || 0;
          const existing = perClient.get(clientId) || { newSales: 0, amc: 0 };
          existing.amc += revenue;
          perClient.set(clientId, existing);
        }
      }
    }

    let totalNewSales = 0;
    let totalAMC = 0;
    const rows: Array<Omit<IClientWiseRevenue, 'percentageOfTotal'>> = [];

    for (const [clientId, revenue] of perClient) {
      const totalRevenue = revenue.newSales + revenue.amc;
      if (totalRevenue === 0) continue;

      const client = clientMap.get(clientId);
      totalNewSales += revenue.newSales;
      totalAMC += revenue.amc;

      rows.push({
        clientId,
        clientName: client?.name || 'Unknown',
        industry: client?.industry || 'Unknown',
        newSalesRevenue: revenue.newSales,
        amcRevenue: revenue.amc,
        totalRevenue,
      });
    }

    const grandTotal = totalNewSales + totalAMC;
    const clientsSorted: IClientWiseRevenue[] = rows
      .sort((a, b) => b.totalRevenue - a.totalRevenue)
      .map((r) => ({
        ...r,
        percentageOfTotal: grandTotal > 0 ? (r.totalRevenue / grandTotal) * 100 : 0,
      }));

    const fyLabel = `FY${(fiscalYear % 100).toString().padStart(2, '0')}-${((fiscalYear + 1) % 100).toString().padStart(2, '0')}`;

    return {
      fiscalYear: fyLabel,
      orderTypes: orderTypes || 'all',
      clients: clientsSorted,
      grandTotal,
      totalNewSales,
      totalAMC,
    };
  }
}
