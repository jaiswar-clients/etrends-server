import * as fs from 'fs';
import * as path from 'path';
import { Types } from 'mongoose';
import { useHarness } from '@test/support/harness';
import { freezeToday, ist, istIso } from '@test/support/dates';

describe('Orders: create, edit, cancel, delete (OrderService)', () => {
  const h = useHarness();

  /** Body the Edit Order screen sends (CreateOrderDto), with the fields the service reads. */
  const orderBody = (product: any, over: any = {}) => ({
    products: [String(product._id)],
    base_cost: 1_000_000,
    amc_rate: { percentage: 20, amount: 200_000 },
    status: 'active',
    purchased_date: istIso('2026-04-10'),
    payment_terms: [],
    other_documents: [],
    agreements: [],
    purchase_order_document: '',
    ...over,
  });
  const storedOrder = (id: unknown) => h.fx.raw(h.models.order, id);
  const storedAmc = (id: unknown) => h.fx.raw(h.models.amc, id);

  describe('createOrder', () => {
    it('stores the order the way production holds it and creates its AMC: client_id as a string, AMC client_id as an ObjectId', async () => {
      const product = await h.fx.product();
      const client = await h.fx.client();

      const created = await h.orderService.createOrder(
        String(client._id),
        orderBody(product, {
          amc_start_date: istIso('2026-04-01'),
          payment_terms: [
            {
              name: 'Full',
              percentage_from_base_cost: 100,
              calculated_amount: 1_000_000,
              status: 'invoice',
              invoice_date: istIso('2026-04-12'),
            },
          ],
        }) as any,
      );

      const order = await storedOrder(created._id);
      expect(typeof order.client_id).toBe('string');
      expect(order).toMatchObject({
        pending_balance: 1_000_000,
        total_paid: 0,
        status: 'active',
      });
      expect(order.payment_terms[0].invoice_date).toBe(istIso('2026-04-12')); // stays a string
      expect(order.amc_start_date).toEqual(ist('2026-04-01'));

      const amc = await storedAmc(order.amc_id);
      expect(String(amc.client_id)).toBe(String(client._id));
      expect(amc.client_id).toBeInstanceOf(Types.ObjectId);
      expect(amc).toMatchObject({
        total_cost: 1_000_000,
        amount: 200_000,
        amc_percentage: 20,
        payments: [],
      });
      expect(amc.start_date).toEqual(ist('2026-04-01'));

      const owner = await h.fx.raw(h.models.client, client._id);
      expect(owner.orders.map(String)).toEqual([String(order._id)]);
      expect(owner.amcs.map(String)).toEqual([String(amc._id)]);
    });

    it('the 1970 placeholder from the order form is never stored as an AMC start date', async () => {
      const product = await h.fx.product();
      const client = await h.fx.client();
      const created = await h.orderService.createOrder(
        String(client._id),
        orderBody(product, {
          amc_start_date: '1970-01-01T00:00:00.000Z',
        }) as any,
      );
      const order = await storedOrder(created._id);
      expect(order.amc_start_date).toBeUndefined();
      expect((await storedAmc(order.amc_id)).start_date).toBeUndefined();
    });

    it('an unknown product creates no order and no AMC', async () => {
      h.allowErrors();
      const client = await h.fx.client();
      await expect(
        h.orderService.createOrder(
          String(client._id),
          orderBody({ _id: new Types.ObjectId() }) as any,
        ),
      ).rejects.toMatchObject({ status: 500 });
      expect(await h.models.order.countDocuments({})).toBe(0);
      expect(await h.models.amc.countDocuments({})).toBe(0);
    });
  });

  describe('updateOrder', () => {
    it('moving the AMC start date re-dates the unpaid payments and leaves the paid ones alone', async () => {
      const product = await h.fx.product();
      const client = await h.fx.client();
      const order = await h.fx.order(client, {
        products: [product._id],
        amc_start_date: ist('2025-04-01'),
      });
      const amc = await h.fx.amc(client, order, [
        h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
        h.fx.amcPayment('2026-04-01', '2027-04-01', 'to_be_created', 200_000),
      ]);

      await h.orderService.updateOrder(
        String(order._id),
        orderBody(product, { amc_start_date: istIso('2025-07-01') }) as any,
      );

      expect((await storedOrder(order._id)).amc_start_date).toEqual(
        ist('2025-07-01'),
      );
      const doc = await storedAmc(amc._id);
      expect(doc.start_date).toEqual(ist('2025-07-01'));
      expect(
        doc.payments.map((p: any) => [p.status, p.from_date, p.to_date]),
      ).toEqual([
        ['paid', ist('2025-04-01'), ist('2026-04-01')], // history is never rewritten
        ['to_be_created', ist('2026-07-01'), ist('2027-07-01')], // start + one cycle
      ]);
    });

    it('a new AMC rate applies from the first cycle that starts a full cycle after today, never to current or past payments', async () => {
      freezeToday('2026-12-09'); // current cycle end = 9 Dec 2027
      const product = await h.fx.product();
      const client = await h.fx.client();
      const order = await h.fx.order(client, { products: [product._id] });
      const amc = await h.fx.amc(client, order, [
        h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
        h.fx.amcPayment('2026-04-01', '2027-04-01', 'invoice', 200_000),
        h.fx.amcPayment('2027-04-01', '2028-04-01', 'to_be_created', 200_000),
        h.fx.amcPayment('2028-04-01', '2029-04-01', 'to_be_created', 200_000),
      ]);

      await h.orderService.updateOrder(
        String(order._id),
        orderBody(product, {
          amc_rate: { percentage: 25, amount: 250_000 },
        }) as any,
      );

      const doc = await storedAmc(amc._id);
      expect(
        doc.payments.map((p: any) => [p.amc_rate_applied, p.amc_rate_amount]),
      ).toEqual([
        [20, 200_000],
        [20, 200_000],
        [20, 200_000], // starts 1 Apr 2027, before the current cycle ends
        [25, 250_000], // starts 1 Apr 2028
      ]);
      expect(doc).toMatchObject({ amc_percentage: 25, amount: 250_000 });
    });

    it('file links the screen posts back are saved as the original keys: no percent-encoding drift', async () => {
      // Past bug: a percent-encoding change turned k___a&b.pdf into k___a%26b.pdf on the next save
      const keys = {
        po: 'k1___WNS-LARS&-LICM.pdf',
        invoice: 'k2___a#b.pdf',
        agreement: 'k3___100%.pdf',
        other: 'k4___(1) é.pdf',
      };
      for (const key of Object.values(keys))
        fs.writeFileSync(path.join(h.filesDir, key), 'x');
      const product = await h.fx.product();
      const client = await h.fx.client();
      const order = await h.fx.order(client, {
        products: [product._id],
        purchase_order_document: keys.po,
        payment_terms: [
          h.fx.orderTerm('Advance', 100_000, 'invoice', '2026-04-12', {
            invoice_document: keys.invoice,
          }),
        ],
        agreements: [
          {
            start: ist('2026-04-01'),
            end: ist('2027-03-31'),
            document: keys.agreement,
          },
        ],
        other_documents: [{ title: 'Annex', url: keys.other }],
      });
      await h.fx.amc(client, order);

      const view: any = await h.orderService.getOrderById(String(order._id));
      expect(view.purchase_order_document).toBe(
        'http://api.test/v1/files/' + encodeURIComponent(keys.po),
      );

      await h.orderService.updateOrder(
        String(order._id),
        orderBody(product, {
          purchase_order_document: view.purchase_order_document,
          payment_terms: view.payment_terms,
          agreements: view.agreements.map((a: any) => ({
            start: a.start,
            end: a.end,
            document: a.document,
          })),
          other_documents: view.other_documents.map((d: any) => ({
            title: d.title,
            url: d.url,
          })),
        }) as any,
      );

      const stored = await storedOrder(order._id);
      expect(stored.purchase_order_document).toBe(keys.po);
      expect(stored.payment_terms[0].invoice_document).toBe(keys.invoice);
      expect(stored.agreements[0].document).toBe(keys.agreement);
      expect(stored.other_documents[0].url).toBe(keys.other);
    });
  });

  describe('updateAmcPaymentById', () => {
    const seedPayments = async () => {
      const client = await h.fx.client();
      const order = await h.fx.order(client);
      const amc = await h.fx.amc(client, order, [
        h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
        h.fx.amcPayment('2026-04-01', '2027-04-01', 'to_be_created', 200_000),
      ]);
      return { amc, before: (await storedAmc(amc._id)).payments };
    };

    it('editing a payment changes that payment only: same _id, fields not sent are kept, file links become bare keys, a value can be cleared', async () => {
      // Past bug: the payment was replaced by a new subdocument (new _id, fields not sent were lost)
      const { amc, before } = await seedPayments();
      const id = String(before[1]._id);

      await h.orderService.updateAmcPaymentById(String(amc._id), id, {
        status: 'invoice',
        invoice_number: 'INV-77',
        invoice_date: istIso('2026-05-02'),
        invoice_document: 'http://10.0.77.201:3000/v1/files/k___inv.pdf',
      } as any);
      await h.orderService.updateAmcPaymentById(String(amc._id), id, {
        invoice_number: '',
      } as any);

      const after = (await storedAmc(amc._id)).payments;
      expect(after).toHaveLength(2);
      expect(after[1]._id).toEqual(before[1]._id);
      expect(after[1]).toMatchObject({
        status: 'invoice',
        invoice_number: '', // cleared on purpose
        invoice_date: ist('2026-05-02'),
        invoice_document: 'k___inv.pdf',
        from_date: ist('2026-04-01'),
        to_date: ist('2027-04-01'),
        amc_rate_amount: 200_000,
        total_cost: 1_000_000,
      });
      expect(after[0]).toEqual(before[0]);
    });

    it('a field sent as undefined keeps the stored value: marking a payment paid without a received date does not wipe the one on file', async () => {
      const client = await h.fx.client();
      const order = await h.fx.order(client);
      const amc = await h.fx.amc(client, order, [
        h.fx.amcPayment('2026-04-01', '2027-04-01', 'invoice', 200_000, {
          invoice_date: ist('2026-05-02'),
          received_date: ist('2026-06-15'),
        }),
      ]);
      const [before] = (await storedAmc(amc._id)).payments;

      await h.orderService.updateAmcPaymentById(
        String(amc._id),
        String(before._id),
        { status: 'paid', received_date: undefined } as any,
      );

      const [after] = (await storedAmc(amc._id)).payments;
      expect(after).toMatchObject({
        status: 'paid',
        received_date: ist('2026-06-15'), // kept
        invoice_date: ist('2026-05-02'),
      });
    });

    it('a field sent as null is cleared: the stored value becomes null', async () => {
      const client = await h.fx.client();
      const order = await h.fx.order(client);
      const amc = await h.fx.amc(client, order, [
        h.fx.amcPayment('2026-04-01', '2027-04-01', 'invoice', 200_000, {
          invoice_date: ist('2026-05-02'),
          received_date: ist('2026-06-15'),
        }),
      ]);
      const [before] = (await storedAmc(amc._id)).payments;

      await h.orderService.updateAmcPaymentById(
        String(amc._id),
        String(before._id),
        { invoice_date: null } as any,
      );

      const [after] = (await storedAmc(amc._id)).payments;
      expect(after.invoice_date).toBeNull(); // cleared on purpose
      expect(after.received_date).toEqual(ist('2026-06-15')); // untouched
      expect(after._id).toEqual(before._id);
    });
  });

  describe('cancelOrder', () => {
    it('marks the order inactive from today and records who / when; a second cancel is refused', async () => {
      freezeToday('2026-08-15');
      const client = await h.fx.client();
      const order = await h.fx.order(client);

      const result = await h.orderService.cancelOrder(
        String(order._id),
        'Client left',
        ['LARS'],
      );
      expect(result).toMatchObject({
        status: 'inactive',
        cancellation_reason: 'Client left',
      });

      const stored = await storedOrder(order._id);
      const now = new Date('2026-08-15T12:00:00+05:30');
      expect(stored).toMatchObject({
        status: 'inactive',
        cancelled_at: now,
        cancellation_reason: 'Client left',
        cancelled_products: ['LARS'],
      });
      expect(stored.status_logs).toHaveLength(1);
      expect(stored.status_logs[0]).toMatchObject({
        from: 'active',
        to: 'inactive',
        date: now,
      });

      await expect(
        h.orderService.cancelOrder(String(order._id), 'again'),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        h.orderService.cancelOrder(String(order._id), ''),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        h.orderService.cancelOrder(String(new Types.ObjectId()), 'x'),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('everything dated before the cancellation stays in the reports, later AMC periods and invoices drop out', async () => {
      // Client rule 2026-12-08: data before the inactive date counts, on or after it does not.
      freezeToday('2026-08-15');
      const client = await h.fx.client();
      const order = await h.fx.order(client, {
        payment_terms: [
          h.fx.orderTerm('May invoice', 70_000, 'invoice', '2026-05-10'),
          h.fx.orderTerm('September invoice', 30_000, 'invoice', '2026-09-01'),
        ],
      });
      await h.fx.amc(client, order, [
        h.fx.amcPayment('2026-04-01', '2026-10-01', 'paid', 50_000),
        h.fx.amcPayment('2026-10-01', '2027-04-01', 'paid', 50_000),
      ]);

      await h.orderService.cancelOrder(String(order._id), 'Client left');

      const outstanding = (await h.orderService.getPendingPayments(1, 20, {}))
        .data;
      expect(outstanding.data.map((r: any) => r.amount)).toEqual([70_000]);
      const { summary } = await h.revenue.getRevenueDashboard({
        filter: 'monthly',
        year: 2026,
      });
      expect(summary.totalAMCRevenue).toBe(50_000);
      expect(summary.totalNewSalesRevenue).toBe(100_000); // an invoice already raised still counts as sales
    });
  });

  describe('deleteOrderById', () => {
    it('removes the order with its licences, customizations, services, AMC and reminders, and takes it off the client; other orders stay', async () => {
      const client = await h.fx.client();
      const order = await h.fx.order(client);
      const other = await h.fx.order(client);
      const amc = await h.fx.amc(client, order);
      const otherAmc = await h.fx.amc(client, other);
      const licence = await h.fx.license(order);
      const customization = await h.fx.customization(order);
      const service = await h.fx.additionalService(order);
      const otherLicence = await h.fx.license(other);
      await h.models.order.updateOne(
        { _id: order._id },
        {
          $set: {
            licenses: [licence._id],
            customizations: [customization._id],
            additional_services: [service._id],
          },
        },
      );
      await h.models.reminder.collection.insertMany([
        {
          reminder_id: 'r1',
          order_id: order._id,
          from: 'a',
          to: 'b',
          subject: 's',
        },
        {
          reminder_id: 'r2',
          license_id: licence._id,
          from: 'a',
          to: 'b',
          subject: 's',
        },
        {
          reminder_id: 'r3',
          order_id: other._id,
          from: 'a',
          to: 'b',
          subject: 's',
        },
      ]);

      await h.orderService.deleteOrderById(String(order._id));

      expect(await storedOrder(order._id)).toBeNull();
      expect(await storedAmc(amc._id)).toBeNull();
      expect(await h.fx.raw(h.models.license, licence._id)).toBeNull();
      expect(
        await h.fx.raw(h.models.customization, customization._id),
      ).toBeNull();
      expect(
        await h.fx.raw(h.models.additionalService, service._id),
      ).toBeNull();
      expect(
        (await h.models.reminder.collection.find({}).toArray()).map(
          (r: any) => r.reminder_id,
        ),
      ).toEqual(['r3']);

      expect(await storedOrder(other._id)).not.toBeNull();
      expect(await storedAmc(otherAmc._id)).not.toBeNull();
      expect(await h.fx.raw(h.models.license, otherLicence._id)).not.toBeNull();

      const owner = await h.fx.raw(h.models.client, client._id);
      expect(owner.orders.map(String)).toEqual([String(other._id)]);
      expect(owner.amcs.map(String)).toEqual([String(otherAmc._id)]);
    });

    it("an order without an AMC deletes only its own reminders: other orders' and standalone reminders stay", async () => {
      // Past bug: the reminder filter held { amc_id: undefined }, which matched every reminder with no amc_id
      const client = await h.fx.client();
      const order = await h.fx.order(client); // no AMC: order.amc_id is not set
      const other = await h.fx.order(client);
      const otherAmc = await h.fx.amc(client, other);
      const licence = await h.fx.license(order);
      await h.models.order.updateOne(
        { _id: order._id },
        { $set: { licenses: [licence._id] } },
      );
      const reminder = (reminder_id: string, ids: Record<string, unknown>) => ({
        reminder_id,
        from: 'a',
        to: 'b',
        subject: 's',
        ...ids,
      });
      await h.models.reminder.collection.insertMany([
        reminder('own-order', { order_id: order._id }),
        reminder('own-licence', { license_id: licence._id }),
        reminder('other-order', { order_id: other._id }),
        reminder('other-amc', { amc_id: otherAmc._id }),
        reminder('standalone', {}),
      ]);

      await h.orderService.deleteOrderById(String(order._id));

      expect(await storedOrder(order._id)).toBeNull();
      expect(
        (await h.models.reminder.collection.find({}).toArray())
          .map((r: any) => r.reminder_id)
          .sort(),
      ).toEqual(['other-amc', 'other-order', 'standalone']);
    });

    it('also takes the order off a client whose lists hold string ids (older rows)', async () => {
      const client = await h.fx.client();
      const order = await h.fx.order(client);
      const other = await h.fx.order(client);
      const amc = await h.fx.amc(client, order);
      const otherAmc = await h.fx.amc(client, other);
      // Client.orders / amcs are Mixed arrays: older clients hold the ids as strings
      await h.models.client.collection.updateOne(
        { _id: client._id },
        {
          $set: {
            orders: [String(order._id), String(other._id)],
            amcs: [String(amc._id), String(otherAmc._id)],
          },
        },
      );

      await h.orderService.deleteOrderById(String(order._id));

      const owner = await h.fx.raw(h.models.client, client._id);
      expect(owner.orders).toEqual([String(other._id)]);
      expect(owner.amcs).toEqual([String(otherAmc._id)]);
    });
  });
});
