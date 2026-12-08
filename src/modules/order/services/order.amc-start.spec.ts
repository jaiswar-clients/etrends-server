import { HttpException } from '@nestjs/common';
import { Types } from 'mongoose';
import { OrderService } from './order.service';
import { PAYMENT_STATUS_ENUM } from '@/db/schema/amc/amc.schema';

/**
 * AMC start date handling (client issues 2026-12-08):
 * 1. an order edited without an AMC start date was saved with 1970-01-01, so
 *    the Purchases list showed the AMC tag;
 * 2. "Create Payments" could not create the first AMC payment.
 */
describe('OrderService AMC start date', () => {
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const build = (models: Partial<Record<string, any>>) =>
    new (OrderService as any)(
      models.order ?? {},
      {},
      {},
      models.product ?? {},
      models.client ?? {},
      {},
      models.amc ?? {},
      {},
      logger,
      { get: (x: string) => x },
      {},
    ) as OrderService;

  describe('updateOrder', () => {
    it('stores no AMC start date when the form sends the 1970 placeholder', async () => {
      const findByIdAndUpdate = jest.fn().mockResolvedValue({
        _id: new Types.ObjectId(),
        base_cost: 1000,
        amc_rate: { percentage: 20, amount: 200 },
        amc_id: null,
      });
      const service = build({
        order: {
          findById: jest.fn(() => ({
            populate: jest.fn().mockResolvedValue({
              amc_rate: { percentage: 20, amount: 200 },
              amc_id: null,
            }),
          })),
          findByIdAndUpdate,
        },
        product: { find: jest.fn().mockResolvedValue([{ _id: 'p1' }]) },
      });

      await service.updateOrder('68e0eb80a42ab3aa106cb6ca', {
        products: ['p1'],
        payment_terms: [],
        other_documents: [],
        agreements: [],
        amc_rate: { percentage: 20, amount: 200 },
        amc_start_date: '1970-01-01T00:00:00.000Z',
      } as any);

      expect(findByIdAndUpdate.mock.calls[0][1].amc_start_date).toBeNull();
    });
  });

  describe('getAmcReviewByOrderId', () => {
    it('refuses to build a schedule without a real AMC start date', async () => {
      const service = build({
        order: {
          findById: jest.fn(() => ({
            populate: jest.fn().mockResolvedValue({
              _id: 'o1',
              amc_id: 'a1',
              amc_start_date: new Date(0),
            }),
          })),
        },
        amc: { findById: jest.fn().mockResolvedValue({ _id: 'a1' }) },
      });
      await expect(service.getAmcReviewByOrderId('o1')).rejects.toMatchObject({
        status: 400,
      });
    });
  });

  describe('createAmcPaymentsTillYear', () => {
    const opening = [
      {
        from_date: 'Tue Dec 01 2026',
        to_date: 'Wed Dec 01 2027',
        status: PAYMENT_STATUS_ENUM.TO_BE_CREATED,
        amc_frequency: 12,
        amc_rate_applied: 17,
        amc_rate_amount: 246500,
        total_cost: 1450000,
      },
    ];
    const order = {
      _id: new Types.ObjectId(),
      amc_start_date: new Date(2026, 11, 1),
      base_cost: 1450000,
      amc_rate: { percentage: 17, amount: 246500 },
      client_id: { amc_frequency_in_months: 12 },
      customizations: [],
      licenses: [],
    };
    const setup = (amcOrder: any = order) => {
      const amcDoc: any = { _id: 'amc1', payments: [], order_id: amcOrder };
      const findByIdAndUpdate = jest.fn().mockResolvedValue(null);
      const amcModel = {
        findById: jest.fn((id: string) => ({
          populate: jest.fn().mockResolvedValue(amcDoc),
          // final reload: payments as saved so far
          then: (res: any) => res({ _id: id, payments: amcDoc.payments }),
        })),
        findByIdAndUpdate,
      };
      const service = build({ amc: amcModel });
      const review = jest
        .spyOn(service, 'getAmcReviewByOrderId')
        .mockResolvedValue(opening as any);
      return { service, findByIdAndUpdate, review };
    };

    it('creates the first AMC payment from the AMC start date when none exist', async () => {
      const { service, findByIdAndUpdate, review } = setup();
      const res = await service.createAmcPaymentsTillYear('amc1', 2027, {
        createOpening: true,
      });

      expect(review).toHaveBeenCalledWith(String(order._id));
      expect(findByIdAndUpdate).toHaveBeenCalledWith('amc1', {
        payments: opening,
      });
      expect(res).toMatchObject({ newPaymentsCreated: 1, totalPayments: 1 });
    });

    it('then extends the new schedule to the requested year', async () => {
      const { service, findByIdAndUpdate } = setup();
      const res = await service.createAmcPaymentsTillYear('amc1', 2029, {
        createOpening: true,
      });

      // opening Dec 2026-Dec 2027 + Dec 2027-Dec 2028 + Dec 2028-Dec 2029
      expect(res).toMatchObject({ newPaymentsCreated: 3, totalPayments: 3 });
      const pushed = findByIdAndUpdate.mock.calls
        .map((c) => c[1].$push?.payments)
        .filter(Boolean);
      expect(pushed.map((p: any) => p.from_date.getFullYear())).toEqual([
        2027, 2028,
      ]);
    });

    it('rejects an AMC whose start date is the 1970 placeholder', async () => {
      const { service, review } = setup({ ...order, amc_start_date: new Date(0) });
      await expect(
        service.createAmcPaymentsTillYear('amc1', 2027, { createOpening: true }),
      ).rejects.toBeInstanceOf(HttpException);
      expect(review).not.toHaveBeenCalled();
    });

    it('bulk runs (no createOpening) still leave AMCs without payments untouched', async () => {
      const { service, findByIdAndUpdate, review } = setup();
      const res = await service.createAmcPaymentsTillYear('amc1', 2027);
      expect(res).toMatchObject({ newPaymentsCreated: 0, totalPayments: 0 });
      expect(review).not.toHaveBeenCalled();
      expect(findByIdAndUpdate).not.toHaveBeenCalled();
    });
  });
});
