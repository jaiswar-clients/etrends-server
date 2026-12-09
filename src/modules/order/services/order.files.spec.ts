import { Types } from 'mongoose';
import { OrderService } from './order.service';

const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
// OrderService.findById(orderId).select('amc_rate'): the order whose AMC rate an add-on without its own rate takes
const findOrder = () =>
  jest.fn().mockReturnValue({
    select: jest.fn().mockResolvedValue({ amc_rate: { percentage: 20 } }),
  });
// An edit looks the add-on up first (to re-price it when the cost changes); none here, these tests are about file keys
const findNone = () => jest.fn().mockResolvedValue(null);
const build = (models: Record<string, any>) =>
  new (OrderService as any)(
    models.order ?? {},
    models.license ?? {},
    models.customization ?? {},
    {},
    {},
    models.additionalService ?? {},
    models.amc ?? {},
    {},
    logger,
    { get: (x: string) => x },
    {},
  ) as OrderService;

const FRONTEND_URL = 'http://10.0.77.201:3000/v1/files/k___252604005-Paytm.pdf';

describe('AMC payment file references', () => {
  it('updateAmcPaymentById stores bare keys', async () => {
    const paymentId = new Types.ObjectId();
    const amcDoc: any = {
      payments: [{ _id: paymentId, status: 'invoice' }],
      save: jest.fn().mockResolvedValue(undefined),
    };
    const service = build({
      amc: { findById: jest.fn().mockResolvedValue(amcDoc) },
    });

    await service.updateAmcPaymentById('a1', String(paymentId), {
      invoice_document: FRONTEND_URL,
      purchase_order_document: 'k___po.pdf',
    } as any);

    expect(amcDoc.payments[0].invoice_document).toBe('k___252604005-Paytm.pdf');
    expect(amcDoc.payments[0].purchase_order_document).toBe('k___po.pdf');
  });

  it('addPaymentsIntoAmc stores bare keys', async () => {
    const amcDoc: any = {
      payments: [],
      save: jest.fn().mockResolvedValue(undefined),
    };
    const service = build({
      amc: { findById: jest.fn().mockResolvedValue(amcDoc) },
    });

    await service.addPaymentsIntoAmc('a1', [
      { invoice_document: FRONTEND_URL, status: 'paid' } as any,
    ]);

    expect(amcDoc.payments[0].invoice_document).toBe('k___252604005-Paytm.pdf');
  });
});

describe('addLicense', () => {
  it('saves the PO number, PO document and invoice details from payment terms', async () => {
    const created: any[] = [];
    const licenseModel: any = jest.fn().mockImplementation((data: any) => {
      created.push(data);
      return {
        ...data,
        _id: new Types.ObjectId(),
        save: jest.fn().mockResolvedValue(undefined),
      };
    });
    const service = build({
      license: licenseModel,
      amc: {
        findOne: jest
          .fn()
          .mockResolvedValue({ _id: 'a1', total_cost: 1000, amount: 200 }),
        findByIdAndUpdate: jest.fn().mockResolvedValue({}),
      },
      order: {
        findById: findOrder(),
        findByIdAndUpdate: jest.fn().mockResolvedValue({}),
      },
    });

    await service.addLicense('507f1f77bcf86cd799439011', {
      product_id: '507f1f77bcf86cd799439012',
      cost_per_license: 1000,
      total_license: 2,
      purchase_date: '2026-12-01',
      purchase_order_number: 'PO-77',
      purchase_order_document: 'k___po.pdf',
      payment_terms: [
        {
          name: 'Full Payment',
          percentage_from_base_cost: 100,
          calculated_amount: 2000,
          status: 'invoice',
          invoice_number: 'INV-9',
          invoice_date: '2026-12-02',
          invoice_document: 'k___inv.pdf',
        },
      ],
    } as any);

    expect(created[0]).toMatchObject({
      purchase_order_number: 'PO-77',
      purchase_order_document: 'k___po.pdf',
      invoice_number: 'INV-9',
      payment_status: 'invoice',
    });
    expect(created[0].payment_terms[0]).toMatchObject({
      invoice_number: 'INV-9',
      invoice_document: 'k___inv.pdf',
    });
  });
});

describe('licence, customization and service file references', () => {
  const ORDER_ID = '507f1f77bcf86cd799439011';
  const PRODUCT_ID = '507f1f77bcf86cd799439012';
  const PO_URL = 'http://10.0.77.201:3000/v1/files/k___po%26x.pdf';
  const INV_URL = 'http://10.0.77.201:3000/v1/files/k___inv.pdf';
  const SERVICE_URL = 'http://10.0.77.201:3000/v1/files/k___svc.pdf';

  const created = () => {
    const rows: any[] = [];
    const model: any = jest.fn().mockImplementation((data: any) => {
      rows.push(data);
      return {
        ...data,
        _id: new Types.ObjectId(),
        save: jest.fn().mockResolvedValue(undefined),
      };
    });
    return { rows, model };
  };
  const amc = {
    findOne: jest
      .fn()
      .mockResolvedValue({ _id: 'a1', total_cost: 1000, amount: 200 }),
    findByIdAndUpdate: jest.fn().mockResolvedValue({}),
  };
  const order = {
    findById: findOrder(),
    findByIdAndUpdate: jest.fn().mockResolvedValue({}),
  };

  it('addLicense saves an absolute frontend PO URL as the bare key', async () => {
    const { rows, model } = created();
    const service = build({ license: model, amc, order });

    await service.addLicense(ORDER_ID, {
      product_id: PRODUCT_ID,
      cost_per_license: 1000,
      total_license: 2,
      purchase_date: '2026-12-01',
      purchase_order_number: 'PO-77',
      purchase_order_document: PO_URL,
      payment_terms: [
        {
          name: 'Full Payment',
          percentage_from_base_cost: 100,
          calculated_amount: 2000,
          status: 'invoice',
          invoice_number: 'INV-9',
          invoice_date: '2026-12-02',
          invoice_document: INV_URL,
        },
      ],
    } as any);

    expect(rows[0].purchase_order_document).toBe('k___po&x.pdf');
    expect(rows[0].invoice_document).toBe('k___inv.pdf');
    expect(rows[0].payment_terms[0].invoice_document).toBe('k___inv.pdf');
  });

  it('updateLicenseById saves absolute file URLs as bare keys', async () => {
    const findByIdAndUpdate = jest.fn().mockResolvedValue({});
    const service = build({ license: { findById: findNone(), findByIdAndUpdate } });

    await service.updateLicenseById('l1', {
      cost_per_license: 1000,
      total_license: 2,
      purchase_order_document: PO_URL,
      invoice_document: INV_URL,
    } as any);

    const [, update] = findByIdAndUpdate.mock.calls[0];
    expect(update.$set.purchase_order_document).toBe('k___po&x.pdf');
    expect(update.$set.invoice_document).toBe('k___inv.pdf');
  });

  it('addCustomization saves absolute file URLs as bare keys', async () => {
    const { rows, model } = created();
    const service = build({ customization: model, amc, order });

    await service.addCustomization(ORDER_ID, {
      product_id: PRODUCT_ID,
      cost: 500,
      modules: [],
      purchase_order_document: PO_URL,
      payment_terms: [
        {
          name: 'Full Payment',
          percentage_from_base_cost: 100,
          status: 'invoice',
          invoice_date: '2026-12-02',
          invoice_document: INV_URL,
        },
      ],
    } as any);

    expect(rows[0].purchase_order_document).toBe('k___po&x.pdf');
    expect(rows[0].invoice_document).toBe('k___inv.pdf');
    expect(rows[0].payment_terms[0].invoice_document).toBe('k___inv.pdf');
  });

  it('updateCustomizationById saves absolute file URLs as bare keys', async () => {
    const findByIdAndUpdate = jest.fn().mockResolvedValue({});
    const service = build({ customization: { findById: findNone(), findByIdAndUpdate } });

    await service.updateCustomizationById('c1', {
      cost: 500,
      purchase_order_document: PO_URL,
      invoice_document: INV_URL,
    } as any);

    const [, update] = findByIdAndUpdate.mock.calls[0];
    expect(update.purchase_order_document).toBe('k___po&x.pdf');
    expect(update.invoice_document).toBe('k___inv.pdf');
  });

  it('addAdditionalService saves absolute file URLs as bare keys', async () => {
    const { rows, model } = created();
    const service = build({ additionalService: model, amc, order });

    await service.addAdditionalService(ORDER_ID, {
      product_id: PRODUCT_ID,
      name: 'Training',
      cost: 300,
      purchase_order_document: PO_URL,
      invoice_document: INV_URL,
      service_document: SERVICE_URL,
    } as any);

    expect(rows[0]).toMatchObject({
      purchase_order_document: 'k___po&x.pdf',
      invoice_document: 'k___inv.pdf',
      service_document: 'k___svc.pdf',
    });
  });

  it('updateAdditionalServiceById saves absolute file URLs as bare keys', async () => {
    const findByIdAndUpdate = jest.fn().mockResolvedValue({});
    const service = build({ additionalService: { findById: findNone(), findByIdAndUpdate } });

    await service.updateAdditionalServiceById('s1', {
      cost: 300,
      purchase_order_document: PO_URL,
      invoice_document: INV_URL,
      service_document: SERVICE_URL,
    } as any);

    const [, update] = findByIdAndUpdate.mock.calls[0];
    expect(update).toMatchObject({
      purchase_order_document: 'k___po&x.pdf',
      invoice_document: 'k___inv.pdf',
      service_document: 'k___svc.pdf',
    });
  });
});
