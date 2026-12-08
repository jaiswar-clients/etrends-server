import { HttpException } from '@nestjs/common';
import {
  AMC_FILTER,
  PAYMENT_STATUS_ENUM,
  normalizePaymentStatus,
} from '@/common/types/enums/order.enum';
import { OrderController } from './order.controller';

// 'pending' was renamed 'to_be_created' on 2026-11-21. Old bookmarks, saved
// filters and API clients still send 'pending': the controller maps it before
// the service sees it. The arguments the service receives ARE the contract here.
describe('payment status lifecycle at the API boundary', () => {
  const build = () => {
    const service = {
      loadAllOrdersWithAttributes: jest
        .fn()
        .mockResolvedValue({ purchases: [], pagination: {} }),
      loadAllAMC: jest.fn().mockResolvedValue({}),
    };
    const logger = { log: jest.fn(), error: jest.fn() };
    return {
      service,
      controller: new OrderController(service as any, logger as any),
    };
  };

  it('the lifecycle is to_be_created -> proforma -> invoice -> paid and "pending" is the old name of the first step', () => {
    expect(Object.values(PAYMENT_STATUS_ENUM)).toEqual([
      'to_be_created',
      'proforma',
      'invoice',
      'paid',
    ]);
    expect(normalizePaymentStatus('pending')).toBe('to_be_created');
    for (const status of Object.values(PAYMENT_STATUS_ENUM))
      expect(normalizePaymentStatus(status)).toBe(status);
  });

  it('Purchases list: payment_status=pending reaches the service as to_be_created; an unknown value is a 400', async () => {
    const { service, controller } = build();
    const call = (paymentStatus: string) =>
      controller.loadAllOrdersWithAttributes(
        1,
        10,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        paymentStatus as any,
      );

    await call('pending');
    expect(service.loadAllOrdersWithAttributes).toHaveBeenCalledWith(
      1,
      10,
      expect.objectContaining({ paymentStatus: 'to_be_created' }),
    );

    await expect(call('bogus')).rejects.toBeInstanceOf(HttpException);
    expect(service.loadAllOrdersWithAttributes).toHaveBeenCalledTimes(1);
  });

  it('AMC list: filter=pending,paid reaches the service as to_be_created,paid; no filter means to be created; an unknown value is a 400', async () => {
    const { service, controller } = build();
    const call = (filter?: string) =>
      controller.loadAllAMC(
        1,
        10,
        filter as any,
        undefined as any,
        undefined as any,
        undefined as any,
        undefined as any,
      );

    await call('pending,paid');
    expect(service.loadAllAMC).toHaveBeenLastCalledWith(
      1,
      10,
      [AMC_FILTER.TO_BE_CREATED, AMC_FILTER.PAID],
      expect.any(Object),
    );

    await call(undefined);
    expect(service.loadAllAMC).toHaveBeenLastCalledWith(
      1,
      10,
      [AMC_FILTER.TO_BE_CREATED],
      expect.any(Object),
    );

    await expect(call('bogus')).rejects.toMatchObject({ status: 400 });
  });
});
