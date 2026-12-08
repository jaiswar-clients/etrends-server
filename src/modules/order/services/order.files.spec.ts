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
