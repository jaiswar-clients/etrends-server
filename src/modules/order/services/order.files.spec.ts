import { Types } from 'mongoose';
import { OrderService } from './order.service';

const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
const build = (models: Record<string, any>) =>
  new (OrderService as any)(
    models.order ?? {},
    models.license ?? {},
    {},
    {},
    {},
    {},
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
    const service = build({ amc: { findById: jest.fn().mockResolvedValue(amcDoc) } });

    await service.updateAmcPaymentById('a1', String(paymentId), {
      invoice_document: FRONTEND_URL,
      purchase_order_document: 'k___po.pdf',
    } as any);

    expect(amcDoc.payments[0].invoice_document).toBe('k___252604005-Paytm.pdf');
    expect(amcDoc.payments[0].purchase_order_document).toBe('k___po.pdf');
  });

  it('addPaymentsIntoAmc stores bare keys', async () => {
    const amcDoc: any = { payments: [], save: jest.fn().mockResolvedValue(undefined) };
    const service = build({ amc: { findById: jest.fn().mockResolvedValue(amcDoc) } });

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
      return { ...data, _id: new Types.ObjectId(), save: jest.fn().mockResolvedValue(undefined) };
    });
    const service = build({
      license: licenseModel,
      amc: {
        findOne: jest.fn().mockResolvedValue({ _id: 'a1', total_cost: 1000, amount: 200 }),
        findByIdAndUpdate: jest.fn().mockResolvedValue({}),
      },
      order: { findByIdAndUpdate: jest.fn().mockResolvedValue({}) },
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
