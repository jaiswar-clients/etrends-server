import { Test, TestingModule } from '@nestjs/testing';
import { ReportService } from './report.service';
import { getModelToken } from '@nestjs/mongoose';
import { LoggerService } from '@/common/logger/services/logger.service';
import { Model } from 'mongoose';
import { AMCDocument, PAYMENT_STATUS_ENUM } from '@/db/schema/amc/amc.schema';
import { OrderDocument } from '@/db/schema/order/product-order.schema';
import { CustomizationDocument } from '@/db/schema/order/customization.schema';
import { LicenseDocument } from '@/db/schema/order/license.schema';
import { AdditionalServiceDocument } from '@/db/schema/order/additional-service.schema';
import { ProductDocument } from '@/db/schema/product.schema';
import { ClientDocument } from '@/db/schema/client.schema';

describe('ReportService', () => {
  let service: ReportService;
  let amcModel: Model<AMCDocument>;
  let orderModel: Model<OrderDocument>;
  let customizationModel: Model<CustomizationDocument>;
  let licenseModel: Model<LicenseDocument>;
  let additionalServiceModel: Model<AdditionalServiceDocument>;
  let productModel: Model<ProductDocument>;
  let clientModel: Model<ClientDocument>;
  let loggerService: LoggerService;

  const createMockModel = (findReturn: any = []) => ({
    find: jest.fn().mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(findReturn),
        }),
        lean: jest.fn().mockResolvedValue(findReturn),
      }),
      lean: jest.fn().mockResolvedValue(findReturn),
    }),
    findById: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    }),
    findByIdAndUpdate: jest.fn().mockResolvedValue(null),
  });

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReportService,
        { provide: getModelToken('Order'), useValue: createMockModel() },
        { provide: getModelToken('License'), useValue: createMockModel() },
        { provide: getModelToken('Customization'), useValue: createMockModel() },
        { provide: getModelToken('Product'), useValue: createMockModel() },
        { provide: getModelToken('Client'), useValue: createMockModel() },
        { provide: getModelToken('AdditionalService'), useValue: createMockModel() },
        {
          provide: getModelToken('AMC'),
          useValue: {
            find: jest.fn().mockReturnValue({
              populate: jest.fn().mockReturnValue({
                lean: jest.fn().mockResolvedValue([]),
              }),
              lean: jest.fn().mockResolvedValue([]),
            }),
            findWithDeleted: jest.fn().mockReturnValue({
              populate: jest.fn().mockReturnValue({
                lean: jest.fn().mockResolvedValue([]),
              }),
              lean: jest.fn().mockResolvedValue([]),
            }),
            findByIdAndUpdate: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: LoggerService,
          useValue: { error: jest.fn(), log: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<ReportService>(ReportService);
    amcModel = module.get<Model<AMCDocument>>(getModelToken('AMC'));
    orderModel = module.get<Model<OrderDocument>>(getModelToken('Order'));
    customizationModel = module.get<Model<CustomizationDocument>>(
      getModelToken('Customization'),
    );
    licenseModel = module.get<Model<LicenseDocument>>(getModelToken('License'));
    additionalServiceModel = module.get<Model<AdditionalServiceDocument>>(
      getModelToken('AdditionalService'),
    );
    productModel = module.get<Model<ProductDocument>>(getModelToken('Product'));
    clientModel = module.get<Model<ClientDocument>>(getModelToken('Client'));
    loggerService = module.get<LoggerService>(LoggerService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ─── Helpers ─────────────────────────────────────────────────────────────
  const mockOrdersFind = (data: any[]) => {
    (orderModel.find as jest.Mock).mockReturnValue({
      populate: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(data),
      }),
      lean: jest.fn().mockResolvedValue(data),
    });
  };

  const mockSimpleFind = (model: any, data: any[]) => {
    (model.find as jest.Mock).mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue(data),
        }),
        lean: jest.fn().mockResolvedValue(data),
      }),
      lean: jest.fn().mockResolvedValue(data),
    });
  };

  const mockAmcFind = (data: any[]) => {
    (amcModel.find as jest.Mock).mockReturnValue({
      populate: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(data),
      }),
      lean: jest.fn().mockResolvedValue(data),
    });
    (amcModel as any).findWithDeleted.mockReturnValue({
      populate: jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue(data),
      }),
      lean: jest.fn().mockResolvedValue(data),
    });
  };

  // ─── getAMCAnnualBreakdown ───────────────────────────────────────────────
  describe('getAMCAnnualBreakdown', () => {
    it('should group AMC by order.amc_start_date and exclude proforma', async () => {
      mockAmcFind([
        {
          amount: 500,
          payments: [
            { from_date: new Date('2023-06-01'), status: PAYMENT_STATUS_ENUM.PAID, amc_rate_amount: 500 },
            { from_date: new Date('2023-06-01'), status: PAYMENT_STATUS_ENUM.TO_BE_CREATED, amc_rate_amount: 500 },
            { from_date: new Date('2023-06-01'), status: PAYMENT_STATUS_ENUM.PROFORMA, amc_rate_amount: 100 },
          ],
          order_id: { amc_start_date: new Date('2023-06-01') },
        },
      ]);

      const result = await service.getAMCAnnualBreakdown('monthly', { startDate: new Date('2023-06-01'), endDate: new Date('2023-06-30') });

      expect(result).toEqual([
        {
          period: 'June 2023',
          totalExpected: 1000, // paid + pending, proforma excluded
          totalCollected: 500, // only paid
        },
      ]);
    });

    it('should skip AMC payments with null from_date or outside range', async () => {
      mockAmcFind([
        {
          amount: 500,
          payments: [
            { from_date: new Date('2022-06-01'), status: PAYMENT_STATUS_ENUM.PAID, amc_rate_amount: 500 },
            { from_date: null, status: PAYMENT_STATUS_ENUM.PAID, amc_rate_amount: 500 },
          ],
          order_id: { amc_start_date: new Date('2022-06-01') },
        },
      ]);

      const result = await service.getAMCAnnualBreakdown('monthly', { startDate: new Date('2023-06-01'), endDate: new Date('2023-06-30') });

      expect(result).toEqual([]);
    });
  });

  // ─── getProductWiseRevenueDistribution ───────────────────────────────────
  describe('getProductWiseRevenueDistribution', () => {

    it('should skip orders with no invoice_date in payment_terms', async () => {
      mockOrdersFind([
        {
          products: [{ _id: 'prod1', name: 'Product A' }],
          payment_terms: [
            { invoice_date: null, calculated_amount: 1000, status: 'paid' },
          ],
        },
      ]);

      mockSimpleFind(customizationModel, []);
      mockSimpleFind(licenseModel, []);
      mockSimpleFind(additionalServiceModel, []);

      const result = await service.getProductWiseRevenueDistribution('monthly', { startDate: new Date('2023-06-01'), endDate: new Date('2023-06-30') });

      expect(result).toEqual([]);
    });
  });

  // ─── getIndustryWiseRevenueDistribution ──────────────────────────────────
  describe('getIndustryWiseRevenueDistribution', () => {
    it('should group new sales by invoice_date and AMC by amc_start_date per industry', async () => {
      const mockClient = { industry: 'Tech' };

      mockOrdersFind([
        {
          client_id: mockClient,
          payment_terms: [
            { invoice_date: new Date('2023-06-15'), calculated_amount: 1000, status: 'paid' },
          ],
        },
      ]);

      mockSimpleFind(customizationModel, [
        { invoice_date: new Date('2023-06-10'), cost: 300, payment_status: 'paid', order_id: { client_id: mockClient } },
      ]);

      mockSimpleFind(licenseModel, []);
      mockSimpleFind(additionalServiceModel, []);
      mockAmcFind([
        {
          amount: 500,
          payments: [
            { from_date: new Date('2023-06-01'), status: PAYMENT_STATUS_ENUM.PAID, amc_rate_amount: 500 },
          ],
          order_id: { amc_start_date: new Date('2023-06-01'), client_id: mockClient },
          client_id: mockClient,
        },
      ]);

      (clientModel.findById as jest.Mock).mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockClient),
      });

      const result = await service.getIndustryWiseRevenueDistribution('monthly', { month: 6, year: 2023 });

      expect(result.length).toBeGreaterThan(0);
      const techEntry = result.find((r: any) => r.industry === 'Tech');
      expect(techEntry).toBeDefined();
      expect(techEntry.period).toBe('June 2023');
      // 1000 + 300 + 500 = 1800
      expect(techEntry.revenue).toBe(1800);
    });

    it('should exclude proforma orders and null invoice_date terms from industry totals', async () => {
      const mockClient = { industry: 'Finance' };

      mockOrdersFind([
        {
          client_id: mockClient,
          payment_terms: [
            { invoice_date: new Date('2023-06-15'), calculated_amount: 1000, status: 'paid' },
            { invoice_date: new Date('2023-06-15'), calculated_amount: 500, status: 'proforma' },
            { invoice_date: null, calculated_amount: 300, status: 'paid' },
          ],
        },
      ]);

      mockSimpleFind(customizationModel, []);
      mockSimpleFind(licenseModel, []);
      mockSimpleFind(additionalServiceModel, []);
      mockAmcFind([]);

      const result = await service.getIndustryWiseRevenueDistribution('monthly', { month: 6, year: 2023 });

      const financeEntry = result.find((r: any) => r.industry === 'Finance');
      expect(financeEntry).toBeDefined();
      expect(financeEntry.revenue).toBe(1000);
    });
  });

});

