import { Test, TestingModule } from '@nestjs/testing';
import { OrderService } from './order.service';
import { getModelToken } from '@nestjs/mongoose';
import { LoggerService } from '@/common/logger/services/logger.service';
import { StorageService } from '@/common/storage/services/storage.service';
import {
  AMC,
  AMCDocument,
  PAYMENT_STATUS_ENUM,
} from '@/db/schema/amc/amc.schema';
import { Model, Types } from 'mongoose';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ORDER_STATUS_ENUM } from '@/common/types/enums/order.enum';

describe('OrderService', () => {
  let service: OrderService;
  let amcModel: Model<AMCDocument>;
  let orderModel: Model<any>;
  let loggerService: LoggerService;

  const createMockDoc = (overrides: any = {}) => ({
    _id: new Types.ObjectId(),
    ...overrides,
    save: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(), ...overrides }),
  });

  beforeEach(async () => {
    const mockLicenseModel = jest.fn().mockImplementation((data: any) => createMockDoc(data));
    (mockLicenseModel as any).find = jest.fn().mockReturnValue({
      populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
      lean: jest.fn().mockResolvedValue([]),
    });

    const mockCustomizationModel = jest.fn().mockImplementation((data: any) => createMockDoc(data));
    (mockCustomizationModel as any).find = jest.fn().mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        lean: jest.fn().mockResolvedValue([]),
      }),
      lean: jest.fn().mockResolvedValue([]),
    });

    const mockAdditionalServiceModel = jest.fn().mockImplementation((data: any) => createMockDoc(data));
    (mockAdditionalServiceModel as any).find = jest.fn().mockReturnValue({
      populate: jest.fn().mockReturnValue({
        populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
        lean: jest.fn().mockResolvedValue([]),
      }),
      lean: jest.fn().mockResolvedValue([]),
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrderService,
        {
          provide: getModelToken('Order'),
          useValue: {
            findById: jest.fn().mockReturnThis(),
            populate: jest.fn().mockReturnThis(),
            findByIdAndUpdate: jest.fn().mockResolvedValue(null),
            find: jest.fn().mockReturnValue({
              populate: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue([]) }),
              lean: jest.fn().mockResolvedValue([]),
            }),
          }
        },
        { provide: getModelToken('License'), useValue: mockLicenseModel },
        { provide: getModelToken('Customization'), useValue: mockCustomizationModel },
        { provide: getModelToken('Product'), useValue: {} },
        { provide: getModelToken('Client'), useValue: {} },
        { provide: getModelToken('AdditionalService'), useValue: mockAdditionalServiceModel },
        {
          provide: getModelToken('AMC'),
          useValue: {
            find: jest.fn(),
            findByIdAndUpdate: jest.fn().mockResolvedValue(null),
            findById: jest.fn(),
            findOne: jest.fn(),
          },
        },
        {
          provide: getModelToken('Reminder'),
          useValue: jest.fn().mockImplementation((data: any) => createMockDoc(data)),
        },
        {
          provide: LoggerService,
          useValue: { log: jest.fn(), error: jest.fn() },
        },
        { provide: StorageService, useValue: {} },
        {
          provide: CACHE_MANAGER,
          useValue: {
            get: jest.fn(),
            set: jest.fn(),
            del: jest.fn(),
            reset: jest.fn(),
          }
        }
      ],
    }).compile();

    service = module.get<OrderService>(OrderService);
    amcModel = module.get<Model<AMCDocument>>(getModelToken('AMC'));
    orderModel = module.get(getModelToken('Order'));
    loggerService = module.get<LoggerService>(LoggerService);
  });

  describe('getAmcReviewByOrderId', () => {
    const mockOrderId = 'order123';
    const mockAmcId = 'amc123';
    const mockOrder = {
      _id: mockOrderId,
      amc_start_date: new Date('2024-01-01'),
      amc_id: mockAmcId,
      base_cost: 10000,
      amc_rate: {
        percentage: 20,
        amount: 2000
      },
      agreements: [
        {
          start: new Date('2024-01-01'),
          end: new Date('2026-01-01'),
          document: 'agreement_doc.pdf'
        }
      ],
      status_logs: [
        {
          date: new Date('2024-03-01'),
          from: ORDER_STATUS_ENUM.ACTIVE,
          to: ORDER_STATUS_ENUM.INACTIVE,
        },
        {
          date: new Date('2024-05-01'),
          from: ORDER_STATUS_ENUM.INACTIVE,
          to: ORDER_STATUS_ENUM.ACTIVE,
        }
      ],
      client_id: {
        amc_frequency_in_months: 12
      },
      customizations: [
        {
          purchased_date: new Date('2024-06-01'),
          cost: 5000
        }
      ],
      licenses: [
        {
          purchase_date: new Date('2024-08-01'),
          rate: {
            amount: 1000
          },
          total_license: 2
        }
      ]
    };

    const mockAmc = {
      _id: mockAmcId,
      order_id: mockOrderId,
      payments: [
        {
          from_date: new Date('2024-01-01'),
          to_date: new Date('2025-01-01'),
          status: PAYMENT_STATUS_ENUM.PAID,
        }
      ]
    };

    beforeEach(() => {
      jest.spyOn(orderModel, 'findById').mockReturnThis();
      jest.spyOn(orderModel, 'populate').mockResolvedValue(mockOrder);
      jest.spyOn(amcModel, 'findById').mockResolvedValue(mockAmc);
      jest.spyOn(loggerService, 'log').mockImplementation();
      jest.spyOn(loggerService, 'error').mockImplementation();

      // Mock Date.now to return a fixed date
      jest.spyOn(Date, 'now').mockReturnValue(new Date('2024-10-01').getTime());
    });

    afterEach(() => {
      jest.clearAllMocks();
      jest.restoreAllMocks();
    });

    it('should throw an exception when order is not found', async () => {
      jest.spyOn(orderModel, 'populate').mockResolvedValue(null);

      await expect(service.getAmcReviewByOrderId(mockOrderId)).rejects.toThrow(
        new HttpException('Order not found', HttpStatus.NOT_FOUND)
      );

      expect(loggerService.error).toHaveBeenCalledWith(
        expect.stringContaining(JSON.stringify({
          message: 'getAmcReviewByOrderId: Order not found',
          data: { orderId: mockOrderId },
        }))
      );
    });

    it('should throw an exception when AMC is not found', async () => {
      jest.spyOn(amcModel, 'findById').mockResolvedValue(null);

      await expect(service.getAmcReviewByOrderId(mockOrderId)).rejects.toThrow(
        new HttpException('AMC not found', HttpStatus.NOT_FOUND)
      );

      expect(loggerService.error).toHaveBeenCalledWith(
        expect.stringContaining(JSON.stringify({
          message: 'getAmcReviewByOrderId: AMC not found',
          data: { orderId: mockOrderId, amcId: mockOrder.amc_id },
        }))
      );
    });
  });
});
