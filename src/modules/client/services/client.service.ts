import { Client, ClientDocument } from '@/db/schema/client.schema';
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { SoftDeleteModel } from 'mongoose-delete';
import { CreateNewClientDto } from '../dto/create-client.dto';
import { LoggerService } from '@/common/logger/services/logger.service';
import { encrypt } from '@/utils/cryptography';
import { Order, OrderDocument } from '@/db/schema/order/product-order.schema';
import { AMC, AMCDocument, PAYMENT_STATUS_ENUM } from '@/db/schema/amc/amc.schema';
import { Product, ProductDocument } from '@/db/schema/product.schema';
import { INDUSTRIES_ENUM } from '@/common/types/enums/industry.enum';
import { ORDER_STATUS_ENUM } from '@/common/types/enums/order.enum';
import { Types } from 'mongoose';
import { Reminder, ReminderDocument } from '@/db/schema/reminders/reminder.schema';
import { License, LicenseDocument } from '@/db/schema/order/license.schema';
import {
  Customization,
  CustomizationDocument,
} from '@/db/schema/order/customization.schema';
import {
  AdditionalService,
  AdditionalServiceDocument,
} from '@/db/schema/order/additional-service.schema';
import {
  clientInactiveDatesOf,
  inactiveSince,
  isInactiveOn,
  refKey,
  toValidDate,
} from '@/modules/order/utils/inactive-rule';

/** Auditor (license) count: base = licenses_with_base_price on new orders, additional = licenses bought later. */
export interface IAuditorCount {
  base: number;
  additional: number;
  total: number;
}

export interface IAuditorCountDetail {
  source: 'New Order' | 'Additional License';
  id: string;
  orderId: string;
  products: string;
  count: number;
  date: Date | null;
  paymentStatus?: string;
}

interface ClientFilterOptions {
  parentCompanyId?: string;
  clientName?: string;
  industry?: string; // now can be comma-separated for multi-select
  productId?: string; // already comma-separated
  startDate?: string;
  endDate?: string;
  hasOrders?: string;
  status?: string; // 'active', 'inactive', or comma-separated both
  financialYear?: number; // e.g. 2024 means FY 2024-25
}

@Injectable()
export class ClientService {
  constructor(
    @InjectModel(Client.name)
    private clientModel: SoftDeleteModel<ClientDocument>,
    @InjectModel(Order.name) private orderModel: SoftDeleteModel<OrderDocument>,
    @InjectModel(Product.name)
    private productModel: SoftDeleteModel<ProductDocument>,
    @InjectModel(AMC.name)
    private amcModel: SoftDeleteModel<AMCDocument>,
    @InjectModel(Reminder.name)
    private reminderModel: SoftDeleteModel<ReminderDocument>,
    @InjectModel(License.name)
    private licenseModel: SoftDeleteModel<LicenseDocument>,
    private loggerService: LoggerService,
    @InjectModel(Customization.name)
    private customizationModel: SoftDeleteModel<CustomizationDocument>,
    @InjectModel(AdditionalService.name)
    private additionalServiceModel: SoftDeleteModel<AdditionalServiceDocument>,
  ) {}

  /**
   * Auditor counts per client.
   * base       = order.licenses_with_base_price (set on the New Order)
   * additional = license.total_license of licenses purchased on those orders
   * Inactive / deleted orders and their licenses are excluded. Licenses count
   * regardless of payment status (they are purchased seats).
   * Raw collection queries: client_id / order_id are stored as strings in old rows.
   */
  async getAuditorCounts(
    clientIds: string[],
    withDetails = false,
  ): Promise<Map<string, IAuditorCount & { details?: IAuditorCountDetail[] }>> {
    const result = new Map<string, IAuditorCount & { details?: IAuditorCountDetail[] }>();
    const ids = [...new Set(clientIds.map(String))];
    for (const id of ids) {
      result.set(id, { base: 0, additional: 0, total: 0, ...(withDetails ? { details: [] } : {}) });
    }
    if (!ids.length) return result;

    const idValues = [
      ...ids,
      ...ids.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id)),
    ];
    const orders = await this.orderModel.collection
      .find({
        client_id: { $in: idValues },
        deleted: { $ne: true },
        status: { $ne: ORDER_STATUS_ENUM.INACTIVE },
      })
      .project({ client_id: 1, licenses_with_base_price: 1, products: 1, purchased_date: 1 })
      .toArray();
    if (!orders.length) return result;

    const clientOfOrder = new Map(orders.map((o) => [String(o._id), String(o.client_id)]));
    const orderIdValues = [...orders.map((o) => o._id), ...orders.map((o) => String(o._id))];
    const licenses = await this.licenseModel.collection
      .find({ order_id: { $in: orderIdValues }, deleted: { $ne: true } })
      .project({ order_id: 1, total_license: 1, product_id: 1, purchase_date: 1, invoice_date: 1, payment_status: 1 })
      .toArray();

    let productName = new Map<string, string>();
    if (withDetails) {
      const products = await this.productModel.find({}).select('name short_name').lean();
      productName = new Map(products.map((p: any) => [String(p._id), p.short_name || p.name]));
    }
    const names = (list: unknown[] = []) =>
      list.map((p) => productName.get(String(p))).filter(Boolean).join(', ');

    for (const order of orders) {
      const entry = result.get(String(order.client_id));
      const count = Number(order.licenses_with_base_price) || 0;
      if (!entry || count <= 0) continue;
      entry.base += count;
      entry.details?.push({
        source: 'New Order',
        id: String(order._id),
        orderId: String(order._id),
        products: names(order.products),
        count,
        date: order.purchased_date ?? null,
      });
    }
    for (const license of licenses) {
      const entry = result.get(clientOfOrder.get(String(license.order_id)) ?? '');
      const count = Number(license.total_license) || 0;
      if (!entry || count <= 0) continue;
      entry.additional += count;
      entry.details?.push({
        source: 'Additional License',
        id: String(license._id),
        orderId: String(license.order_id),
        products: names([license.product_id]),
        count,
        date: license.purchase_date ?? license.invoice_date ?? null,
        paymentStatus: license.payment_status,
      });
    }
    for (const entry of result.values()) {
      entry.total = entry.base + entry.additional;
      entry.details?.sort(
        (a, b) => (a.date ? new Date(a.date).getTime() : 0) - (b.date ? new Date(b.date).getTime() : 0),
      );
    }
    return result;
  }

  /**
   * Clients that are inactive today (ids as strings). A client is inactive when
   * its Inactive Date is today or earlier, or when it has orders and every one
   * of them is inactive today. A client without orders, or with an order that
   * has no status, is active; so is a client whose orders only become inactive
   * on a future date.
   */
  async getInactiveClientIds(now: Date = new Date()): Promise<Set<string>> {
    const [clients, orders] = await Promise.all([
      this.clientModel
        .find({ inactive_date: { $ne: null } })
        .select('inactive_date')
        .lean(),
      this.orderModel
        .find({})
        .select('client_id status status_logs cancelled_at')
        .lean(),
    ]);

    const inactive = new Set<string>();
    for (const [clientId, date] of clientInactiveDatesOf(clients as any[])) {
      if (date <= now) inactive.add(clientId);
    }

    const withOrders = new Set<string>();
    const withActiveOrder = new Set<string>();
    for (const order of orders as any[]) {
      if (!order.client_id) continue;
      const clientId = refKey(order.client_id);
      withOrders.add(clientId);
      if (!isInactiveOn(inactiveSince(order), now)) withActiveOrder.add(clientId);
    }
    for (const clientId of withOrders) {
      if (!withActiveOrder.has(clientId)) inactive.add(clientId);
    }
    return inactive;
  }

  /**
   * Clients with activity in a financial year (April to March): a client
   * created in it (a new client without orders is Active by rule and must
   * show), an order purchased in it, an order payment term invoiced in it, a
   * standalone licence / customization / additional service dated in it (its
   * invoice date, a payment term's invoice date or its purchase date) or an AMC
   * payment period overlapping it. This is not the Purchases FY filter, which
   * works per order. Activity dated on or after the order's / client's
   * inactive date does not count. Standalone items have no client_id: the
   * client is the one of the item's order.
   */
  async getClientIdsInFY(financialYear: number): Promise<Set<string>> {
    const fyStart = new Date(financialYear, 3, 1);
    const fyEnd = new Date(financialYear + 1, 2, 31, 23, 59, 59);
    // Raw collection reads (as the Purchases FY filter does): order_id is a
    // string in old rows, and old rows keep their date in invoice_date,
    // purchase_date (licences) or purchased_date (the others).
    const standaloneItems = (model: { collection: any }): Promise<any[]> =>
      model.collection
        .find({ deleted: { $ne: true } })
        .project({
          order_id: 1,
          invoice_date: 1,
          purchase_date: 1,
          purchased_date: 1,
          'payment_terms.invoice_date': 1,
        })
        .toArray();
    const [clients, orders, amcs, licenses, customizations, additionalServices] =
      await Promise.all([
        // Clients with an Inactive Date, or created in the FY
        this.clientModel
          .find({
            $or: [
              { inactive_date: { $ne: null } },
              { createdAt: { $gte: fyStart, $lte: fyEnd } },
            ],
          })
          .select('inactive_date createdAt')
          .lean(),
        this.orderModel
          .find({})
          .select(
            'client_id status status_logs cancelled_at purchased_date payment_terms',
          )
          .lean(),
        this.amcModel
          .find({})
          .select('client_id order_id payments')
          .populate({ path: 'order_id', select: 'status status_logs cancelled_at' })
          .lean(),
        standaloneItems(this.licenseModel),
        standaloneItems(this.customizationModel),
        standaloneItems(this.additionalServiceModel),
      ]);

    const clientInactiveDates = clientInactiveDatesOf(clients as any[]);
    const inFY = (date: Date | null) => !!date && date >= fyStart && date <= fyEnd;
    // A row dated in the FY counts unless it is dated on or after the inactive date.
    const countsInFY = (raw: unknown, since: Date | null) => {
      const date = toValidDate(raw);
      return inFY(date) && !isInactiveOn(since, date);
    };
    const clientIds = new Set<string>();
    const orderById = new Map<string, any>();

    // A client created in the FY counts, unless created on or after its Inactive Date
    for (const client of clients as any[]) {
      const since = clientInactiveDates.get(refKey(client._id)) ?? null;
      if (countsInFY(client.createdAt, since)) {
        clientIds.add(refKey(client._id));
      }
    }

    for (const order of orders as any[]) {
      orderById.set(refKey(order._id), order);
      if (!order.client_id) continue;
      const clientId = refKey(order.client_id);
      if (clientIds.has(clientId)) continue;
      const since = inactiveSince(order, clientInactiveDates.get(clientId));
      const rowDates = [
        order.purchased_date,
        ...(order.payment_terms || []).map((term: any) => term?.invoice_date),
      ];
      if (rowDates.some((raw) => countsInFY(raw, since))) clientIds.add(clientId);
    }

    // Standalone licences / customizations / additional services have no
    // client_id: the client is the one of the item's order (and so is the
    // inactive date that applies).
    for (const item of [...licenses, ...customizations, ...additionalServices]) {
      const order = orderById.get(refKey(item.order_id));
      if (!order?.client_id) continue;
      const clientId = refKey(order.client_id);
      if (clientIds.has(clientId)) continue;
      const since = inactiveSince(order, clientInactiveDates.get(clientId));
      const itemDates = [
        item.invoice_date,
        item.purchase_date,
        item.purchased_date,
        ...(item.payment_terms || []).map((term: any) => term?.invoice_date),
      ];
      if (itemDates.some((raw) => countsInFY(raw, since))) clientIds.add(clientId);
    }

    for (const amc of amcs as any[]) {
      if (!amc.client_id) continue;
      const clientId = refKey(amc.client_id);
      if (clientIds.has(clientId)) continue;
      const since = inactiveSince(amc.order_id, clientInactiveDates.get(clientId));
      const overlapsFY = (amc.payments || []).some((payment: any) => {
        const from = toValidDate(payment?.from_date);
        const to = toValidDate(payment?.to_date);
        return (
          !!from && !!to && from <= fyEnd && to >= fyStart && !isInactiveOn(since, from)
        );
      });
      if (overlapsFY) clientIds.add(clientId);
    }
    return clientIds;
  }

  async getAllClients(
    page = 1,
    limit = 10,
    fetchAll = false,
    filters: ClientFilterOptions = {},
  ): Promise<{
    clients: any[];
    pagination?: {
      total: number;
      page: number;
      limit: number;
      pages: number;
      hasNextPage: boolean;
      hasPreviousPage: boolean;
    };
  }> {
    try {
      // Validate industry if provided
      if (filters.industry) {
        const industries = filters.industry.split(',').map((s) => s.trim());
        const invalid = industries.filter(
          (i) => !Object.values(INDUSTRIES_ENUM).includes(i as any),
        );
        if (invalid.length > 0) {
          throw new HttpException(
            'Invalid industry value(s)',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      // Validate dates
      let parsedStartDate: Date | undefined = undefined;
      let parsedEndDate: Date | undefined = undefined;

      if (filters.startDate && filters.startDate !== 'undefined') {
        parsedStartDate = new Date(filters.startDate);
        if (isNaN(parsedStartDate.getTime())) {
          this.loggerService.error(
            JSON.stringify({
              message: 'getAllClients: Invalid start date format, ignoring',
              startDate: filters.startDate,
            }),
          );
          parsedStartDate = undefined;
        }
      }

      if (filters.endDate && filters.endDate !== 'undefined') {
        parsedEndDate = new Date(filters.endDate);
        if (isNaN(parsedEndDate.getTime())) {
          this.loggerService.error(
            JSON.stringify({
              message: 'getAllClients: Invalid end date format, ignoring',
              endDate: filters.endDate,
            }),
          );
          parsedEndDate = undefined;
        }
      }

      // Validate date range
      if (parsedStartDate && parsedEndDate && parsedStartDate > parsedEndDate) {
        this.loggerService.warn(
          JSON.stringify({
            message:
              'getAllClients: Start date is after end date, date filter will be ignored',
            startDate: parsedStartDate,
            endDate: parsedEndDate,
          }),
        );
        parsedStartDate = undefined;
        parsedEndDate = undefined;
      }

      this.loggerService.log(
        JSON.stringify({
          message:
            'getAllClients: Fetching clients with pagination and filters',
          data: {
            page,
            limit,
            fetchAll,
            filters,
            startDate: parsedStartDate,
            endDate: parsedEndDate,
          },
        }),
      );

      const filterQuery: any = { is_parent_company: false };
      const idConditions: any[] = [];
      let orderIdsForFilter: Types.ObjectId[] | null = null;

      // Skip createdAt date filtering when financialYear is provided
      // (the FY filter uses getClientIdsInFY instead)
      if (!filters.financialYear) {
        if (parsedStartDate && parsedEndDate) {
          filterQuery.createdAt = {
            $gte: parsedStartDate,
            $lte: parsedEndDate,
          };
        } else if (parsedStartDate) {
          filterQuery.createdAt = { $gte: parsedStartDate };
        } else if (parsedEndDate) {
          filterQuery.createdAt = { $lte: parsedEndDate };
        }
      }

      // 1. Filter by Client Name
      if (filters.clientName && filters.clientName.trim() !== '') {
        filterQuery.name = { $regex: filters.clientName, $options: 'i' };
      }

      // 2. Filter by Parent Company
      if (filters.parentCompanyId && filters.parentCompanyId.trim() !== '') {
        try {
          const parentCompanyObjectId = new Types.ObjectId(
            filters.parentCompanyId,
          );

          // Legacy rows store parent_company_id as strings, not ObjectIds.
          // Query the raw collection so string values are not cast away.
          const childCompanies = await this.clientModel.collection
            .find({
              parent_company_id: {
                $in: [parentCompanyObjectId, parentCompanyObjectId.toString()],
              },
            })
            .project({ _id: 1 })
            .toArray();

          if (childCompanies.length === 0) {
            return {
              clients: [],
              pagination: fetchAll
                ? undefined
                : {
                    total: 0,
                    page,
                    limit,
                    pages: 0,
                    hasNextPage: false,
                    hasPreviousPage: false,
                  },
            };
          }

          idConditions.push({
            _id: { $in: childCompanies.map((company) => company._id) },
          });
        } catch (error: any) {
          this.loggerService.error(
            JSON.stringify({
              message:
                'getAllClients: Invalid parent company ID, skipping filter',
              error: error.message,
              parentCompanyId: filters.parentCompanyId,
            }),
          );
        }
      }

      // 3. Filter by Industry
      if (filters.industry && filters.industry.trim() !== '') {
        const industries = filters.industry.split(',').map((s) => s.trim());
        filterQuery.industry = { $in: industries };
      }

      // 4. Filter by Product ID or short_name (find orders first)
      if (filters.productId && filters.productId.trim() !== '') {
        const identifiers = filters.productId.split(',').map((id) => id.trim());
        const objectIds: (Types.ObjectId | string)[] = [];
        const shortNames: string[] = [];

        identifiers.forEach((identifier) => {
          if (Types.ObjectId.isValid(identifier)) {
            objectIds.push(new Types.ObjectId(identifier));
            objectIds.push(identifier);
          } else {
            shortNames.push(identifier);
          }
        });

        if (shortNames.length > 0) {
          const products = await this.productModel
            .find({ short_name: { $in: shortNames } })
            .select('_id')
            .lean<{ _id: Types.ObjectId }[]>();

          products.forEach((product) => {
            objectIds.push(product._id);
            objectIds.push(product._id.toString());
          });
        }

        if (objectIds.length > 0) {
          // order.products is stored as strings in old rows, so query raw
          // collection to avoid Mongoose casting the filter to ObjectId.
          const ordersWithProducts = await this.orderModel.collection
            .find({ products: { $in: objectIds } })
            .project({ _id: 1 })
            .toArray();

          orderIdsForFilter = ordersWithProducts.map((order) => order._id);

          if (orderIdsForFilter.length === 0) {
            // No orders found with these products
            return {
              clients: [],
              pagination: fetchAll
                ? undefined
                : {
                    total: 0,
                    page,
                    limit,
                    pages: 0,
                    hasNextPage: false,
                    hasPreviousPage: false,
                  },
            };
          }

          filterQuery.orders = { $in: orderIdsForFilter };
        }
      }

      // 5. Filter by hasOrders
      if (filters.hasOrders && filters.hasOrders.trim() !== '') {
        const hasOrdersBoolean = filters.hasOrders.toLowerCase() === 'true';
        if (hasOrdersBoolean) {
          filterQuery.orders = { $exists: true, $ne: [] };
        } else {
          filterQuery.orders = { $exists: false, $eq: [] };
        }
      }

      // 6. Filter by status (active / inactive as of today, see getInactiveClientIds)
      if (filters.status && filters.status.trim() !== '') {
        const statuses = filters.status.split(',').map((s) => s.trim().toLowerCase());
        const wantsActive = statuses.includes('active');
        const wantsInactive = statuses.includes('inactive');
        // Both (or neither) selected: no additional _id filter needed
        if (wantsActive !== wantsInactive) {
          const inactiveClientObjectIds = [...(await this.getInactiveClientIds())]
            .filter((id) => Types.ObjectId.isValid(id))
            .map((id) => new Types.ObjectId(id));
          idConditions.push({
            _id: wantsActive
              ? { $nin: inactiveClientObjectIds }
              : { $in: inactiveClientObjectIds },
          });
        }
      }

      // 7. Filter by financial year: clients with an order, invoice or AMC
      // period in it (done in the query so paging and totals stay correct)
      if (filters.financialYear) {
        const clientIdsInFY = await this.getClientIdsInFY(filters.financialYear);
        idConditions.push({
          _id: {
            $in: [...clientIdsInFY]
              .filter((id) => Types.ObjectId.isValid(id))
              .map((id) => new Types.ObjectId(id)),
          },
        });
      }

      // Merge _id conditions if any
      if (idConditions.length === 1) {
        filterQuery._id = idConditions[0]._id;
      } else if (idConditions.length > 1) {
        filterQuery.$and = idConditions;
      }

      this.loggerService.log(
        JSON.stringify({
          message: 'getAllClients: Constructed filter query',
          data: filterQuery,
        }),
      );

      // Get total count for pagination (only if not fetchAll)
      let totalClients = 0;
      if (!fetchAll) {
        totalClients = await this.clientModel.countDocuments(filterQuery);

        if (totalClients === 0) {
          this.loggerService.log(
            JSON.stringify({
              message: 'getAllClients: No clients found',
              data: filterQuery,
            }),
          );
          return {
            clients: [],
            pagination: {
              total: 0,
              page,
              limit,
              pages: 0,
              hasNextPage: false,
              hasPreviousPage: false,
            },
          };
        }
      }

      // Build query
      let clientQuery = this.clientModel
        .find(filterQuery)
        .sort({ createdAt: -1 })
        .select(
          'orders name industry createdAt parent_company_id client_id inactive_date',
        );

      // Apply pagination if not fetchAll
      if (!fetchAll) {
        clientQuery = clientQuery.skip((page - 1) * limit).limit(limit);
      }

      // Execute query with population
      const clients = await clientQuery.populate({
        path: 'orders',
        model: 'Order',
        select: 'products purchased_date',
        populate: {
          path: 'products',
          model: 'Product',
          select: 'name short_name',
        },
      });

      this.loggerService.log(
        JSON.stringify({
          message: 'getAllClients: Clients fetched successfully',
          count: clients.length,
          page,
          limit,
        }),
      );

      // Transform clients data
      const transformedClients = await Promise.all(
        clients.map(async (client: any) => {
          const clientObj = client.toObject();

          // Extract unique products from orders
          const productSet = new Set();
          const products: string[] = [];

          if (client.orders && client.orders.length > 0) {
            client.orders.forEach((order: any) => {
              if (order.products && order.products.length > 0) {
                order.products.forEach((product: any) => {
                  if (
                    product &&
                    product.name &&
                    !productSet.has(product.name)
                  ) {
                    productSet.add(product.name);
                    products.push(product.name);
                  }
                });
              }
            });
          }

          // Get first order date
          let first_order_date = null;
          if (client.orders && client.orders.length > 0) {
            const ordersWithDates = client.orders
              .filter((order: any) => order.purchased_date)
              .sort(
                (a: any, b: any) =>
                  new Date(a.purchased_date).getTime() -
                  new Date(b.purchased_date).getTime(),
              );

            if (ordersWithDates.length > 0) {
              first_order_date = ordersWithDates[0].purchased_date;
            }
          }

          // Get parent company info
          let parent_company = null;
          if (clientObj.parent_company_id) {
            const parentCompany = await this.clientModel
              .findById(clientObj.parent_company_id)
              .select('name')
              .lean();
            parent_company = parentCompany?.name || null;
          }

          return {
            ...clientObj,
            products,
            first_order_date,
            parent_company,
          };
        }),
      );

      // Auditor counts (one batched lookup for the page)
      const auditorCounts = await this.getAuditorCounts(
        transformedClients.map((c: any) => String(c._id)),
      );
      for (const c of transformedClients as any[]) {
        c.auditor_count = auditorCounts.get(String(c._id)) ?? { base: 0, additional: 0, total: 0 };
      }

      this.loggerService.log(
        JSON.stringify({
          message: 'getAllClients: Completed processing clients',
          data: { processedCount: transformedClients.length },
        }),
      );

      const result: any = {
        clients: transformedClients,
      };

      // Add pagination info if not fetchAll
      if (!fetchAll) {
        result.pagination = {
          total: totalClients,
          page,
          limit,
          pages: Math.ceil(totalClients / limit),
          hasNextPage: page < Math.ceil(totalClients / limit),
          hasPreviousPage: page > 1,
        };
      }

      return result;
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'getAllClients: Failed to get clients',
          error: error.message,
          stack: error.stack,
        }),
      );
      throw new HttpException(
        error.message ?? 'Server failed',
        HttpStatus.BAD_GATEWAY,
        {
          cause: error,
        },
      );
    }
  }

  async exportClientsToExcel(filters: ClientFilterOptions = {}): Promise<Buffer> {
    try {
      this.loggerService.log(
        JSON.stringify({
          message: 'exportClientsToExcel: Generating client Excel export',
          filters,
        }),
      );

      const { clients } = await this.getAllClients(1, 10, true, filters);

      const ExcelJS = require('exceljs');
      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'AMC Management System';
      workbook.created = new Date();
      workbook.modified = new Date();

      const worksheet = workbook.addWorksheet('Clients', {
        properties: { tabColor: { argb: '4F81BD' } },
        pageSetup: {
          paperSize: 9,
          orientation: 'landscape',
          fitToPage: true,
          fitToHeight: 0,
          fitToWidth: 1,
          margins: {
            left: 0.25,
            right: 0.25,
            top: 0.75,
            bottom: 0.75,
            header: 0.3,
            footer: 0.3,
          },
        },
      });

      worksheet.addRow(['Client Export Report']).font = { size: 16, bold: true };
      const generatedRow = worksheet.addRow(['Generated on:', new Date()]);
      generatedRow.getCell(2).numFmt = 'dd-mmm-yyyy hh:mm';

      const activeFilters = Object.entries(filters || {})
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => `${key}: ${value}`);

      const filtersRow = worksheet.addRow([
        'Filters:',
        activeFilters.length > 0 ? activeFilters.join(', ') : 'None',
      ]);
      filtersRow.getCell(1).font = { bold: true };
      worksheet.addRow([]);

      const columns = [
        { header: 'Client Name', key: 'name', width: 30 },
        { header: 'Client ID', key: 'clientId', width: 18 },
        { header: 'Industry', key: 'industry', width: 20 },
        { header: 'Parent Company', key: 'parentCompany', width: 25 },
        { header: 'Products', key: 'products', width: 35 },
        { header: 'Orders Count', key: 'ordersCount', width: 18 },
        { header: 'Auditors (Base)', key: 'auditorsBase', width: 16 },
        { header: 'Auditors (Additional)', key: 'auditorsAdditional', width: 20 },
        { header: 'Auditors (Total)', key: 'auditorsTotal', width: 16 },
        { header: 'First Order Date', key: 'firstOrderDate', width: 20 },
        { header: 'Created At', key: 'createdAt', width: 20 },
      ];

      worksheet.columns = columns.map((column) => ({
        key: column.key,
        width: column.width,
      }));

      const headerRow = worksheet.addRow(columns.map((column) => column.header));
      headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFF' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: '4F81BD' },
        };
        cell.border = {
          top: { style: 'thin' },
          left: { style: 'thin' },
          bottom: { style: 'thin' },
          right: { style: 'thin' },
        };
      });

      clients.forEach((client: any) => {
        const products =
          Array.isArray(client.products) && client.products.length > 0
            ? client.products.join(', ')
            : 'N/A';

        const ordersCount = Array.isArray(client.orders) ? client.orders.length : 0;

        const firstOrderDateRaw = client.first_order_date
          ? new Date(client.first_order_date)
          : null;
        const firstOrderDate =
          firstOrderDateRaw && !isNaN(firstOrderDateRaw.getTime()) ? firstOrderDateRaw : null;

        const createdAtRaw = client.createdAt ? new Date(client.createdAt) : null;
        const createdAt =
          createdAtRaw && !isNaN(createdAtRaw.getTime()) ? createdAtRaw : null;

        const row = worksheet.addRow({
          name: client.name || 'Unknown',
          clientId: client.client_id || 'N/A',
          industry: client.industry || 'N/A',
          parentCompany: client.parent_company || 'N/A',
          products,
          ordersCount,
          auditorsBase: client.auditor_count?.base ?? 0,
          auditorsAdditional: client.auditor_count?.additional ?? 0,
          auditorsTotal: client.auditor_count?.total ?? 0,
          firstOrderDate,
          createdAt,
        });

        row.getCell('ordersCount').alignment = { horizontal: 'center', vertical: 'middle' };

        if (firstOrderDate) {
          row.getCell('firstOrderDate').alignment = {
            horizontal: 'center',
            vertical: 'middle',
          };
          row.getCell('firstOrderDate').numFmt = 'dd-mmm-yyyy';
        }
        if (createdAt) {
          row.getCell('createdAt').alignment = {
            horizontal: 'center',
            vertical: 'middle',
          };
          row.getCell('createdAt').numFmt = 'dd-mmm-yyyy';
        }

        row.eachCell((cell) => {
          cell.border = {
            top: { style: 'thin' },
            left: { style: 'thin' },
            bottom: { style: 'thin' },
            right: { style: 'thin' },
          };
        });
      });

      const sumAuditors = (key: 'base' | 'additional' | 'total') =>
        clients.reduce((s: number, c: any) => s + (c.auditor_count?.[key] ?? 0), 0);
      const totalRow = worksheet.addRow({
        name: 'TOTAL CLIENTS',
        ordersCount: clients.length,
        auditorsBase: sumAuditors('base'),
        auditorsAdditional: sumAuditors('additional'),
        auditorsTotal: sumAuditors('total'),
      });

      totalRow.eachCell((cell, colNumber) => {
        cell.font = { bold: true };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'DDEBF7' },
        };
        cell.border = {
          top: { style: 'thin' },
          left: { style: 'thin' },
          bottom: { style: 'double' },
          right: { style: 'thin' },
        };

        if (colNumber === columns.findIndex((column) => column.key === 'ordersCount') + 1) {
          cell.alignment = { horizontal: 'center' };
        }
      });

      worksheet.autoFilter = {
        from: { row: headerRow.number, column: 1 },
        to: { row: worksheet.rowCount, column: columns.length },
      };

      const buffer = await workbook.xlsx.writeBuffer();

      this.loggerService.log(
        JSON.stringify({
          message: 'exportClientsToExcel: Excel export generated successfully',
          totalClients: clients.length,
          rowCount: worksheet.rowCount,
        }),
      );

      return buffer;
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'exportClientsToExcel: Failed to generate client export',
          error: error.message,
          stack: error.stack,
          filters,
        }),
      );
      throw new HttpException(
        error.message ?? 'Failed to generate client export',
        HttpStatus.INTERNAL_SERVER_ERROR,
        { cause: error },
      );
    }
  }

  async getAllParentCompanies() {
    try {
      this.loggerService.log(
        JSON.stringify({
          message: 'getAllParentCompanies: Fetching Parent Companies',
        }),
      );

      const parentCompanies = await this.clientModel
        .find({
          is_parent_company: true,
        })
        .select('name');

      this.loggerService.warn(
        JSON.stringify({
          message: 'getAllParentCompanies: Parent Companies Fetched',
          parentCompanies,
        }),
      );

      return parentCompanies;
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'getAllParentCompanies: Failed to get parent companies',
          error: error.message,
          stack: error.stack,
        }),
      );
      throw new HttpException(
        error.message ?? 'Server failed',
        HttpStatus.BAD_GATEWAY,
        {
          cause: error,
        },
      );
    }
  }

  async getClientById(id: string) {
    try {
      this.loggerService.log(
        JSON.stringify({
          message: 'getClientById: Fetching Client info ',
          clienId: id,
        }),
      );
      const client = await this.clientModel.findById(id);
      if (client?.parent_company_id) {
        await client.populate({
          path: 'parent_company_id',
          select: 'name _id',
          model: 'Client',
        });
      }

      if (!client) {
        this.loggerService.warn(
          JSON.stringify({
            message: 'getClientById: No Client found by this ID',
            client,
          }),
        );
        throw new HttpException(
          'No Client found by this ID',
          HttpStatus.NOT_FOUND,
        );
      }

      const clientObj = client.toObject();

      if ((clientObj.parent_company_id as any)?._id) {
        const parent_company = clientObj.parent_company_id as any;
        const parentCompany = {
          id: parent_company._id,
          name: parent_company.name,
        };
        clientObj['parent_company'] = parentCompany;
        delete clientObj.parent_company_id;
      }

      const auditor = (await this.getAuditorCounts([id], true)).get(String(id));
      clientObj['auditor_count'] = auditor ?? { base: 0, additional: 0, total: 0, details: [] };

      this.loggerService.warn(
        JSON.stringify({
          message: 'getClientById: Client Fetched',
          clientObj,
        }),
      );
      return clientObj;
    } catch (error: any) {
      console.log(error);
      this.loggerService.error(
        JSON.stringify({
          message: 'getClientById: Failed to create client',
          error: error.message,
          stack: error.stack,
        }),
      );
      throw new HttpException(
        error.message ?? 'Server failed',
        HttpStatus.BAD_GATEWAY,
        {
          cause: error,
        },
      );
    }
  }

  async createClient(body: CreateNewClientDto) {
    const { name, client_id, parent_company } = body;

    this.loggerService.log(
      JSON.stringify({
        message: 'createClient: Initiating client creation process',
        clientName: name,
      }),
    );

    try {
      this.loggerService.log(
        JSON.stringify({
          message: 'createClient: Checking if client already exists',
          client_id,
        }),
      );

      const isClientAlreadyExist = await this.clientModel.findOne({
        client_id,
      });

      if (isClientAlreadyExist) {
        this.loggerService.warn(
          JSON.stringify({
            message: 'createClient: Client already exists with this ID',
            client_id,
          }),
        );
        throw new HttpException(
          'Client already exists with this ID',
          HttpStatus.BAD_REQUEST,
        );
      }

      this.loggerService.log(
        JSON.stringify({
          message: 'createClient: Creating new client in the database',
          clientName: name,
        }),
      );

      if (body.pan_number) {
        body.pan_number = encrypt(body.pan_number);
      }

      if (body.gst_number) {
        body.gst_number = encrypt(body.gst_number);
      }

      if (body.vendor_id) {
        body.vendor_id = encrypt(body.vendor_id);
      }

      if (parent_company.new && parent_company.name) {
        const parentCompany = new this.clientModel({
          name: parent_company.name,
          is_parent_company: true,
        });
        await parentCompany.save();
        body['parent_company_id'] = parentCompany._id;
        delete body.parent_company;
      } else {
        body['parent_company_id'] = parent_company.id;
        delete body.parent_company;
      }

      const client = new this.clientModel({
        ...body,
      });

      const savedClient = await client.save();

      this.loggerService.log(
        JSON.stringify({
          message: 'createClient: Client successfully created',
          clientId: savedClient._id,
          clientName: name,
        }),
      );

      return savedClient;
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'createClient: Failed to create client',
          error: error.message,
          stack: error.stack,
        }),
      );
      throw new HttpException(
        error.message ?? 'Server failed',
        HttpStatus.BAD_GATEWAY,
        {
          cause: error,
        },
      );
    }
  }

  async updateClient(dbClientId: string, body: CreateNewClientDto) {
    const { name, pan_number, parent_company, gst_number, vendor_id } = body;

    this.loggerService.log(
      JSON.stringify({
        message: 'updateClient: Initiating client update process',
        dbClientId,
        clientName: name,
      }),
    );

    try {
      // 1. Check if the client exists
      const client = await this.clientModel.findById(dbClientId);

      if (!client) {
        this.loggerService.warn(
          JSON.stringify({
            message: 'updateClient: Client not found with this ID',
            dbClientId,
          }),
        );
        throw new HttpException(
          'Client not found with this ID',
          HttpStatus.NOT_FOUND,
        );
      }

      this.loggerService.log(
        JSON.stringify({
          message: 'updateClient: Client found, proceeding to update',
          dbClientId,
        }),
      );

      // 2. Encrypt sensitive fields if provided
      if (pan_number) {
        body.pan_number = encrypt(pan_number);
      }

      if (gst_number) {
        body.gst_number = encrypt(gst_number);
      }

      if (vendor_id) {
        body.vendor_id = encrypt(vendor_id);
      }

      if (parent_company.new && parent_company.name) {
        const parentCompany = new this.clientModel({
          name: parent_company.name,
          is_parent_company: true,
        });
        await parentCompany.save();
        body['parent_company_id'] = parentCompany._id;
        delete body.parent_company;
      } else {
        body['parent_company_id'] = parent_company.id;
        delete body.parent_company;
      }

      // 3. Update the client with new data
      const updatedClient = await this.clientModel.findByIdAndUpdate(
        dbClientId,
        { $set: body },
        { new: true }, // Return the updated client document
      );

      this.loggerService.log(
        JSON.stringify({
          message: 'updateClient: Client successfully updated',
          clientId: updatedClient._id,
          clientName: updatedClient.name,
        }),
      );

      return updatedClient;
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'updateClient: Failed to update client',
          error: error.message,
          stack: error.stack,
        }),
      );
      throw new HttpException(
        error.message ?? 'Server failed',
        HttpStatus.BAD_GATEWAY,
        {
          cause: error,
        },
      );
    }
  }

  async getProductsPurchasedByClient(clientId: string) {
    try {
      this.loggerService.log(
        JSON.stringify({
          message:
            'getProductsPurchasedByClient: Fetching Products purchased by client',
          clientId,
        }),
      );

      const client = await this.clientModel.findById(clientId);

      if (!client) {
        this.loggerService.warn(
          JSON.stringify({
            message: 'getProductsPurchasedByClient: No client found by this ID',
            clientId,
          }),
        );
        throw new HttpException(
          'No client found by this ID',
          HttpStatus.NOT_FOUND,
        );
      }

      const orders = await this.orderModel
        .find({
          _id: { $in: client.orders },
        })
        .populate([
          {
            path: 'products',
            model: 'Product',
          },
          {
            path: 'amc_id',
            model: 'AMC',
          },
        ]);

      const products = orders.reduce((acc, order) => {
        const productsWithOrderId = order.products.map((product: any) => ({
          ...product._doc,
          order_id: order._id,
          amc_rate: order.amc_rate,
          total_cost: (order.amc_id as any).total_cost,
          cost_per_license: order.cost_per_license,
        }));

        const uniqueProducts = [...acc];
        productsWithOrderId.forEach((product) => {
          const existingIndex = uniqueProducts.findIndex(
            (p) => p._id.toString() === product._id.toString(),
          );
          if (existingIndex === -1) {
            uniqueProducts.push(product);
          }
        });
        return uniqueProducts;
      }, []);

      this.loggerService.warn(
        JSON.stringify({
          message: 'getProductsPurchasedByClient: Products Fetched',
          products,
        }),
      );

      return products;
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'getProductsPurchasedByClient: Failed to get products',
          error: error.message,
          stack: error.stack,
        }),
      );
      throw new HttpException(
        error.message ?? 'Server failed',
        HttpStatus.BAD_GATEWAY,
        {
          cause: error,
        },
      );
    }
  }

  async getProfitFromClient(clientId: string) {
    try {
      this.loggerService.log(
        JSON.stringify({
          message: 'getProfitFromClient: Getting profits from client',
          clientId,
        }),
      );

      const client = await this.clientModel.findById(clientId);

      if (!client) {
        throw new HttpException('Client not found', HttpStatus.NOT_FOUND);
      }

      const orders = await this.orderModel
        .find({
          _id: { $in: client.orders },
        })
        .populate([
          {
            path: 'customizations',
            model: 'Customization',
          },
          {
            path: 'licenses',
            model: 'License',
          },
          {
            path: 'additional_services',
            model: 'AdditionalService',
          },
          {
            path: 'amc_id',
            model: 'AMC',
          },
          {
            path: 'products',
            model: 'Product',
            select: 'name short_name',
          },
        ]);

      let totalProfit = 0;
      let upcomingAmcProfit = 0;
      let totalAMCCollected = 0;
      let totalBalance = 0;

      // Revenue breakdown
      let revenueBreakdown = {
        base_cost: 0,
        customizations: 0,
        licenses: 0,
        additional_services: 0,
        amc: 0,
      };

      for (const order of orders) {
        // Base order cost
        totalProfit += order.base_cost || 0;
        revenueBreakdown.base_cost += order.base_cost || 0;

        const amc: AMCDocument = order.amc_id as any;

        // Customizations cost
        if (order.customizations?.length) {
          const customizationsCost = order.customizations.reduce(
            (sum: number, customization: any) =>
              sum + (customization.cost || 0),
            0,
          );
          totalProfit += customizationsCost;
          revenueBreakdown.customizations += customizationsCost;
        }

        // Licenses cost
        if (order.licenses?.length) {
          const licensesCost = order.licenses.reduce(
            (sum: number, license: any) =>
              sum + (license.total_license || 0) * (license.rate?.amount || 0),
            0,
          );
          totalProfit += licensesCost;
          revenueBreakdown.licenses += licensesCost;
        }

        // Additional services cost
        if (order.additional_services?.length) {
          const additionalServicesCost = order.additional_services.reduce(
            (sum: number, service: any) => sum + (service.cost || 0),
            0,
          );
          totalProfit += additionalServicesCost;
          revenueBreakdown.additional_services += additionalServicesCost;
        }

        // Compute balance for this order
        const orderTotalValue =
          (order.base_cost || 0) +
          (order.training_and_implementation_cost || 0) +
          (order.customizations?.reduce(
            (sum: number, c: any) => sum + (c.cost || 0),
            0,
          ) || 0) +
          (order.licenses?.reduce(
            (sum: number, l: any) => sum + (l.total_license || 0) * (l.rate?.amount || 0),
            0,
          ) || 0) +
          (order.additional_services?.reduce(
            (sum: number, s: any) => sum + (s.cost || 0),
            0,
          ) || 0);

        const receivedPayments =
          order.payment_terms?.reduce((sum: number, pt: any) => {
            if (
              pt.status === PAYMENT_STATUS_ENUM.PAID ||
              pt.status === PAYMENT_STATUS_ENUM.INVOICE
            ) {
              return sum + (pt.calculated_amount || 0);
            }
            return sum;
          }, 0) || 0;

        totalBalance += orderTotalValue - receivedPayments;

        if (amc?.payments?.length > 1) {
          // exclude first payment as it is free
          const amcPayments = amc.payments.slice(1);
          const totalPaidAmcs = amcPayments.filter(
            (payment) => payment.status === PAYMENT_STATUS_ENUM.PAID,
          ).length;
          const amcCollection = totalPaidAmcs * amc.amount;
          totalAMCCollected += amcCollection;
          revenueBreakdown.amc += amcCollection;
        }
      }

      const formattedOrders = orders.map((order) => ({
        id: order._id,
        products: order.products,
        base_cost: order.base_cost,
        customizations: order.customizations,
        licenses: order.licenses,
        additional_services: order.additional_services,
        amc_details: order.amc_id,

        agreements: order.agreements,
        status: order.status,
        purchased_date: order.purchased_date,
      }));

      return {
        total_profit: totalProfit,
        upcoming_amc_profit: upcomingAmcProfit,
        total_amc_collection: totalAMCCollected,
        balance: totalBalance,
        revenue_breakdown: revenueBreakdown,
        currency: 'INR',
        orders: formattedOrders,
      };
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'getProfitFromClient: Failed to calculate profits',
          error: error.message,
          stack: error.stack,
        }),
      );
      throw new HttpException(
        error.message ?? 'Failed to calculate profits',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  async generateUniqueClientId(): Promise<string> {
    try {
      this.loggerService.log(
        JSON.stringify({
          message: 'generateUniqueClientId: Generating unique client ID',
        }),
      );

      // Get current year last 2 digits
      const yearSuffix = new Date().getFullYear().toString().slice(-2);

      // Find the latest client with ID pattern for current year
      const latestClient = await this.clientModel
        .findOne({
          client_id: new RegExp(`^CL${yearSuffix}`),
        })
        .sort({ client_id: -1 })
        .select('client_id')
        .lean();

      let nextNumber = 1;
      if (latestClient) {
        // Extract number from existing ID and increment
        const currentNumber = parseInt(latestClient.client_id.slice(-4));
        nextNumber = currentNumber + 1;
      }

      // Generate new ID with 4 digit padding
      const newClientId = `CL${yearSuffix}${nextNumber.toString().padStart(4, '0')}`;

      this.loggerService.log(
        JSON.stringify({
          message:
            'generateUniqueClientId: Generated unique client ID successfully',
          clientId: newClientId,
        }),
      );

      return newClientId;
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message:
            'generateUniqueClientId: Failed to generate unique client ID',
          error: error.message,
        }),
      );
      throw new HttpException(
        'Failed to generate unique client ID',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async getClientStats(
    filters: Omit<ClientFilterOptions, 'status'>,
  ): Promise<{ active: number; inactive: number; total: number }> {
    try {
      // Get all matching clients without status filter (fetchAll ignores limit)
      const { clients } = await this.getAllClients(1, 1, true, {
        ...filters,
        status: undefined,
      });

      // Active = not inactive today (same rule as the list's status filter)
      const inactiveIds = await this.getInactiveClientIds();

      const active = clients.filter((c: any) => !inactiveIds.has(String(c._id))).length;
      const total = clients.length;

      return { active, inactive: total - active, total };
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'getClientStats failed',
          error: error.message,
        }),
      );
      throw new HttpException(
        error.message ?? 'Failed to get client stats',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async checkClientDuplicate(
    clientName: string,
    product?: string,
    excludeClientId?: string,
  ): Promise<{
    exists: boolean;
    clients: any[];
  }> {
    try {
      const normalizedName = clientName.toLowerCase().replace(/\s+/g, '');

      this.loggerService.log(
        JSON.stringify({
          message: 'checkClientDuplicate: Checking for duplicate client',
          originalName: clientName,
          normalizedName,
          product,
          excludeClientId,
        }),
      );

      // Fetch only relevant clients and limit for performance
      let query: any = {};
      if (excludeClientId && Types.ObjectId.isValid(excludeClientId)) {
        query._id = { $ne: new Types.ObjectId(excludeClientId) };
      }

      const clients = await this.clientModel
        .find(query)
        .select('name client_id industry createdAt orders inactive_date')
        .lean();

      let filteredClients = clients
        .map((client) => {
          const normalized = client.name.toLowerCase().replace(/\s+/g, '');
          return {
            ...client,
            normalizedName: normalized,
          };
        })
        .filter((client) => client.normalizedName.startsWith(normalizedName))
        .sort((a, b) => {
          // Exact matches first, then alphabetically
          if (a.normalizedName === normalizedName) return -1;
          if (b.normalizedName === normalizedName) return 1;
          return a.normalizedName.localeCompare(b.normalizedName);
        })
        .map(({ normalizedName, ...client }) => client); // Strip temp field

      // If product is provided, further filter by product match
      if (product && product.trim() !== '') {
        const productNormalized = product.toLowerCase().replace(/\s+/g, '');
        const clientsWithProductMatch: any[] = [];

        for (const client of filteredClients) {
          if (!client.orders || client.orders.length === 0) {
            continue;
          }

          const orders = await this.orderModel
            .find({ _id: { $in: client.orders } })
            .populate({
              path: 'products',
              model: 'Product',
              select: 'name short_name _id',
            })
            .lean();

          const hasProductMatch = orders.some((order: any) => {
            if (!order.products || order.products.length === 0) return false;
            return order.products.some((p: any) => {
              const nameMatch =
                p.name &&
                p.name.toLowerCase().replace(/\s+/g, '') === productNormalized;
              const shortNameMatch =
                p.short_name &&
                p.short_name.toLowerCase().replace(/\s+/g, '') ===
                  productNormalized;
              const idMatch =
                p._id &&
                (p._id.toString() === product ||
                  (Types.ObjectId.isValid(product) &&
                    p._id.toString() === new Types.ObjectId(product).toString()));
              return nameMatch || shortNameMatch || idMatch;
            });
          });

          if (hasProductMatch) {
            clientsWithProductMatch.push(client);
          }
        }

        filteredClients = clientsWithProductMatch;
      }

      const exists =
        filteredClients.length > 0 &&
        filteredClients[0].name.toLowerCase().replace(/\s+/g, '') ===
          normalizedName;

      this.loggerService.log(
        JSON.stringify({
          message: 'checkClientDuplicate: Client duplicate search completed',
          exists,
          totalResults: filteredClients.length,
          normalizedName,
        }),
      );

      return {
        exists: filteredClients.length > 0,
        clients: filteredClients,
      };
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'checkClientDuplicate: Failed to check client duplicate',
          error: error.message,
          stack: error.stack,
          clientName,
        }),
      );

      throw new HttpException(
        error.message ?? 'Failed to check client duplicate',
        HttpStatus.BAD_GATEWAY,
        { cause: error },
      );
    }
  }

  async deleteClient(clientId: string): Promise<{ message: string; deletedId: string }> {
    try {
      this.loggerService.log(
        JSON.stringify({
          message: 'deleteClient: Initiating client deletion',
          clientId,
        }),
      );

      // 1. Check if client exists
      const client = await this.clientModel.findById(clientId);
      if (!client) {
        this.loggerService.warn(
          JSON.stringify({
            message: 'deleteClient: Client not found',
            clientId,
          }),
        );
        throw new HttpException('Client not found', HttpStatus.NOT_FOUND);
      }

      // 2. Check if client has child companies (if it's a parent company)
      if (client.is_parent_company && client.child_companies?.length > 0) {
        this.loggerService.warn(
          JSON.stringify({
            message: 'deleteClient: Cannot delete parent company with child companies',
            clientId,
            childCompaniesCount: client.child_companies.length,
          }),
        );
        throw new HttpException(
          'Cannot delete parent company with existing child companies. Please delete or reassign child companies first.',
          HttpStatus.BAD_REQUEST,
        );
      }

      // 3. A client that still has orders cannot be deleted: that would wipe its
      // orders, invoices and AMC history (this is what made old data "disappear").
      // Orders link to the client by client_id (a string in old rows) and from
      // the client's own orders list.
      // client.orders is a Mixed array, so normalise its ids for the raw query.
      const listedOrderIds = (client.orders || [])
        .map((order: any) => refKey(order))
        .filter((id: string) => Types.ObjectId.isValid(id))
        .map((id: string) => new Types.ObjectId(id));
      const orderCount = await this.orderModel.collection.countDocuments({
        deleted: { $ne: true },
        $or: [
          { client_id: { $in: [clientId, new Types.ObjectId(clientId)] } },
          { _id: { $in: listedOrderIds } },
        ],
      });
      if (orderCount > 0) {
        this.loggerService.warn(
          JSON.stringify({
            message: 'deleteClient: Client still has orders, refusing to delete',
            clientId,
            orderCount,
          }),
        );
        throw new HttpException(
          `This client still has ${orderCount} order(s). Delete those orders first, or set the client's Inactive Date / mark the orders inactive to keep their history.`,
          HttpStatus.BAD_REQUEST,
        );
      }

      // 4. Delete all reminders associated with this client
      this.loggerService.log(
        JSON.stringify({
          message: 'deleteClient: Deleting associated reminders',
          clientId,
        }),
      );
      await this.reminderModel.deleteMany({ client_id: new Types.ObjectId(clientId) });

      // 5. If client has a parent company, remove from parent's child_companies array
      if (client.parent_company_id) {
        this.loggerService.log(
          JSON.stringify({
            message: 'deleteClient: Removing from parent company child_companies',
            clientId,
            parentCompanyId: client.parent_company_id,
          }),
        );
        await this.clientModel.updateOne(
          { _id: client.parent_company_id },
          { $pull: { child_companies: new Types.ObjectId(clientId) } },
        );
      }

      // 6. Finally, delete the client
      await this.clientModel.deleteById(clientId);

      this.loggerService.log(
        JSON.stringify({
          message: 'deleteClient: Client deleted successfully',
          clientId,
          clientName: client.name,
        }),
      );

      return {
        message: 'Client deleted successfully',
        deletedId: clientId,
      };
    } catch (error: any) {
      this.loggerService.error(
        JSON.stringify({
          message: 'deleteClient: Failed to delete client',
          error: error.message,
          stack: error.stack,
          clientId,
        }),
      );

      if (error instanceof HttpException) {
        throw error;
      }

      throw new HttpException(
        error.message ?? 'Failed to delete client',
        HttpStatus.BAD_GATEWAY,
        { cause: error },
      );
    }
  }
}
