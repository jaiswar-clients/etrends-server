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
      exportAmcToExcel: jest.fn().mockResolvedValue(Buffer.from('xlsx')),
      exportPurchasesToExcel: jest.fn().mockResolvedValue(Buffer.from('xlsx')),
    };
    const logger = { log: jest.fn(), error: jest.fn() };
    const res = { set: jest.fn(), send: jest.fn() };
    return {
      service,
      res,
      controller: new OrderController(service as any, logger as any),
    };
  };
  type Built = ReturnType<typeof build>;

  // The controller reads every filter from a positional @Query argument. These
  // helpers take them BY NAME and are the only place that knows the order, so a
  // reordered @Query parameter breaks the "reaches the service under its own
  // name" tests below instead of silently shifting a value into another filter.
  interface PurchasesQuery {
    page?: number;
    limit?: number;
    parentCompanyId?: string;
    clientId?: string;
    clientName?: string;
    productId?: string;
    status?: string;
    startDate?: string;
    endDate?: string;
    types?: string;
    includeCancelled?: string;
    paymentStatus?: string;
    amcPending?: string;
  }
  const listPurchases = ({ controller }: Built, q: PurchasesQuery = {}) =>
    controller.loadAllOrdersWithAttributes(
      q.page ?? 1,
      q.limit ?? 10,
      q.parentCompanyId,
      q.clientId,
      q.clientName,
      q.productId,
      q.status as any,
      q.startDate,
      q.endDate,
      q.types,
      q.includeCancelled,
      q.paymentStatus as any,
      q.amcPending,
    );
  const exportPurchases = (
    { controller, res }: Built,
    q: Omit<PurchasesQuery, 'page' | 'limit'> = {},
  ) =>
    controller.exportPurchasesToExcel(
      q.parentCompanyId,
      q.clientId,
      q.clientName,
      q.productId,
      q.status as any,
      q.startDate,
      q.endDate,
      q.types,
      q.includeCancelled,
      q.paymentStatus as any,
      q.amcPending,
      res as any,
    );

  interface AmcQuery {
    page?: number;
    limit?: number;
    filter?: string;
    startDate?: string;
    endDate?: string;
    clientId?: string;
    productId?: string;
  }
  const listAmc = ({ controller }: Built, q: AmcQuery = {}) =>
    controller.loadAllAMC(
      q.page ?? 1,
      q.limit ?? 10,
      q.filter as string,
      q.startDate as string,
      q.endDate as string,
      q.clientId as string,
      q.productId as string,
    );
  const exportAmc = (
    { controller, res }: Built,
    q: Omit<AmcQuery, 'page' | 'limit'> = {},
  ) =>
    controller.exportAmcToExcel(
      q.filter as string,
      q.startDate as string,
      q.endDate as string,
      q.clientId as string,
      q.productId as string,
      res as any,
    );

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

  describe('Purchases list', () => {
    it('payment_status=pending reaches the service as to_be_created; an unknown value is a 400', async () => {
      const built = build();
      const { service } = built;

      await listPurchases(built, { paymentStatus: 'pending' });
      expect(service.loadAllOrdersWithAttributes).toHaveBeenCalledWith(
        1,
        10,
        expect.objectContaining({ paymentStatus: 'to_be_created' }),
      );

      await expect(
        listPurchases(built, { paymentStatus: 'bogus' }),
      ).rejects.toBeInstanceOf(HttpException);
      expect(service.loadAllOrdersWithAttributes).toHaveBeenCalledTimes(1);
    });

    it('every query parameter reaches the service under its own name', async () => {
      const built = build();

      await listPurchases(built, {
        page: 2,
        limit: 25,
        parentCompanyId: 'parent-1',
        clientId: 'client-1',
        clientName: 'Alpha',
        productId: 'LARS',
        status: 'active',
        startDate: '2026-04-01',
        endDate: '2027-03-31',
        types: 'amc,new',
        includeCancelled: 'true',
        paymentStatus: 'invoice',
        amcPending: 'true',
      });

      expect(built.service.loadAllOrdersWithAttributes).toHaveBeenCalledWith(
        2,
        25,
        {
          parentCompanyId: 'parent-1',
          clientId: 'client-1',
          clientName: 'Alpha',
          productId: 'LARS',
          status: 'active',
          startDate: '2026-04-01',
          endDate: '2027-03-31',
          types: 'amc,new',
          includeCancelled: true,
          paymentStatus: 'invoice',
          amcPending: true,
        },
      );
    });
  });

  describe('Purchases export', () => {
    it('payment_status=pending reaches the service as to_be_created; an unknown value is a 400 and nothing is exported', async () => {
      const built = build();
      const { service, res } = built;

      await exportPurchases(built, { paymentStatus: 'pending' });
      expect(service.exportPurchasesToExcel).toHaveBeenCalledWith(
        expect.objectContaining({ paymentStatus: 'to_be_created' }),
      );
      expect(res.send).toHaveBeenCalledTimes(1);

      await expect(
        exportPurchases(built, { paymentStatus: 'bogus' }),
      ).rejects.toBeInstanceOf(HttpException);
      expect(service.exportPurchasesToExcel).toHaveBeenCalledTimes(1);
      expect(res.send).toHaveBeenCalledTimes(1);
    });

    it('every query parameter reaches the service under its own name', async () => {
      const built = build();

      await exportPurchases(built, {
        parentCompanyId: 'parent-1',
        clientId: 'client-1',
        clientName: 'Alpha',
        productId: 'LARS',
        status: 'active',
        startDate: '2026-04-01',
        endDate: '2027-03-31',
        types: 'amc,new',
        includeCancelled: 'true',
        paymentStatus: 'invoice',
        amcPending: 'true',
      });

      expect(built.service.exportPurchasesToExcel).toHaveBeenCalledWith({
        parentCompanyId: 'parent-1',
        clientId: 'client-1',
        clientName: 'Alpha',
        productId: 'LARS',
        status: 'active',
        startDate: new Date('2026-04-01'),
        endDate: new Date('2027-03-31'),
        types: 'amc,new',
        includeCancelled: true,
        paymentStatus: 'invoice',
        amcPending: true,
      });
    });
  });

  describe('AMC list', () => {
    it('filter=pending,paid reaches the service as to_be_created,paid; no filter means to be created; an unknown value is a 400', async () => {
      const built = build();
      const { service } = built;

      await listAmc(built, { filter: 'pending,paid' });
      expect(service.loadAllAMC).toHaveBeenLastCalledWith(
        1,
        10,
        [AMC_FILTER.TO_BE_CREATED, AMC_FILTER.PAID],
        expect.any(Object),
      );

      await listAmc(built);
      expect(service.loadAllAMC).toHaveBeenLastCalledWith(
        1,
        10,
        [AMC_FILTER.TO_BE_CREATED],
        expect.any(Object),
      );

      await expect(listAmc(built, { filter: 'bogus' })).rejects.toMatchObject({
        status: 400,
      });
    });

    it('every query parameter reaches the service under its own name', async () => {
      const built = build();

      await listAmc(built, {
        page: 3,
        limit: 20,
        filter: 'invoice',
        startDate: '2026-04-01',
        endDate: '2027-03-31',
        clientId: 'client-1',
        productId: 'LARS',
      });

      expect(built.service.loadAllAMC).toHaveBeenCalledWith(
        3,
        20,
        [AMC_FILTER.INVOICE],
        {
          startDate: new Date('2026-04-01'),
          endDate: new Date('2027-03-31'),
          clientId: 'client-1',
          productId: 'LARS',
        },
      );
    });
  });

  describe('AMC export', () => {
    it('filter=pending,paid reaches the service as to_be_created,paid; no filter means to be created; an unknown value is a 400 and nothing is exported', async () => {
      const built = build();
      const { service, res } = built;

      await exportAmc(built, { filter: 'pending,paid' });
      expect(service.exportAmcToExcel).toHaveBeenLastCalledWith(
        [AMC_FILTER.TO_BE_CREATED, AMC_FILTER.PAID],
        expect.any(Object),
      );

      await exportAmc(built);
      expect(service.exportAmcToExcel).toHaveBeenLastCalledWith(
        [AMC_FILTER.TO_BE_CREATED],
        expect.any(Object),
      );
      expect(res.send).toHaveBeenCalledTimes(2);

      await expect(exportAmc(built, { filter: 'bogus' })).rejects.toMatchObject(
        { status: 400 },
      );
      expect(service.exportAmcToExcel).toHaveBeenCalledTimes(2);
      expect(res.send).toHaveBeenCalledTimes(2);
    });

    it('every query parameter reaches the service under its own name', async () => {
      const built = build();

      await exportAmc(built, {
        filter: 'invoice',
        startDate: '2026-04-01',
        endDate: '2027-03-31',
        clientId: 'client-1',
        productId: 'LARS',
      });

      expect(built.service.exportAmcToExcel).toHaveBeenCalledWith(
        [AMC_FILTER.INVOICE],
        {
          startDate: new Date('2026-04-01'),
          endDate: new Date('2027-03-31'),
          clientId: 'client-1',
          productId: 'LARS',
        },
      );
    });
  });
});
