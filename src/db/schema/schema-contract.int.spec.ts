import { Types } from 'mongoose';
import { useHarness } from '@test/support/harness';
import { eventually, freezeToday, ist, istIso } from '@test/support/dates';

// One in-memory MongoDB, shared by every test of this file.
const h = useHarness();

// The facts below are what every query in the app has to live with. Several
// production bugs came from assuming the opposite (ObjectId where a string is
// stored, a Date where an ISO string is stored). They run against the REAL
// schemas, so a schema change that breaks one of them shows up here first.
describe('stored shapes the whole app relies on', () => {
  it('Order.client_id is a Mixed path: the string we save is the string stored, so a filter must match both forms', async () => {
    // Past bug: Mongo filters assumed ObjectId while production stores Order.client_id as a string
    const client = await h.fx.client();
    const order = await h.fx.order(client);
    const amc = await h.fx.amc(client, order);

    const rawOrder = await h.fx.raw(h.models.order, order._id);
    const rawAmc = await h.fx.raw(h.models.amc, amc._id);
    expect(h.models.order.schema.path('client_id').instance).toBe('Mixed');
    expect(typeof rawOrder.client_id).toBe('string');
    expect(rawAmc.client_id).toBeInstanceOf(Types.ObjectId); // AMC.client_id is a real ObjectId path

    expect(await h.models.order.countDocuments({ client_id: client._id })).toBe(
      0,
    );
    expect(
      await h.models.order.countDocuments({ client_id: String(client._id) }),
    ).toBe(1);
    expect(
      await h.models.order.countDocuments({
        client_id: { $in: [String(client._id), client._id] },
      }),
    ).toBe(1);
  });

  it('payment_terms are stored as written: invoice_date stays an ISO string and a legacy status is not rejected', async () => {
    // Past bug: comparing payment_terms.invoice_date with Date objects never matched
    const client = await h.fx.client();
    const order = await h.fx.order(client, {
      payment_terms: [
        h.fx.orderTerm('Advance', 100_000, 'pending', '2026-05-10'),
      ],
    });

    const raw = await h.fx.raw(h.models.order, order._id);
    expect(raw.payment_terms[0].invoice_date).toBe('2026-05-09T18:30:00.000Z');
    expect(raw.payment_terms[0].status).toBe('pending');

    const inMay = {
      $gte: '2026-05-01T00:00:00.000Z',
      $lte: '2026-05-31T00:00:00.000Z',
    };
    expect(
      await h.models.order.countDocuments({
        'payment_terms.invoice_date': inMay,
      }),
    ).toBe(1);
    const inMayAsDates = {
      $gte: new Date('2026-05-01'),
      $lte: new Date('2026-05-31'),
    };
    expect(
      await h.models.order.countDocuments({
        'payment_terms.invoice_date': inMayAsDates,
      }),
    ).toBe(0);
  });

  it('licences, customizations and additional services point at their order by a string', async () => {
    const client = await h.fx.client();
    const order = await h.fx.order(client);
    const licence = await h.fx.license(order);
    const customization = await h.fx.customization(order);
    const service = await h.fx.additionalService(order);

    for (const [model, doc] of [
      [h.models.license, licence],
      [h.models.customization, customization],
      [h.models.additionalService, service],
    ] as const) {
      expect(typeof (await h.fx.raw(model, doc._id)).order_id).toBe('string');
    }
    // item payment terms, unlike order terms, hold real Dates
    const withTerms = await h.fx.license(order, {
      payment_terms: [h.fx.itemTerm('Full', 1, 'paid', '2026-05-10')],
    });
    expect(
      (await h.fx.raw(h.models.license, withTerms._id)).payment_terms[0]
        .invoice_date,
    ).toEqual(ist('2026-05-10'));
  });

  it('soft-deleted documents are hidden from find(); a legacy document without the deleted flag is not', async () => {
    const client = await h.fx.client();
    const kept = await h.fx.order(client);
    const removed = await h.fx.order(client);
    await h.fx.softDelete(h.models.order, removed._id);
    const legacy = await h.fx.order(client);
    await h.models.order.collection.updateOne(
      { _id: legacy._id },
      { $unset: { deleted: '' } },
    );

    const ids = (await h.models.order.find({}))
      .map((order: any) => String(order._id))
      .sort();
    expect(ids).toEqual([String(kept._id), String(legacy._id)].sort());
    expect(await h.models.order.countDocuments({})).toBe(2);
  });
});

describe('test harness', () => {
  it('runs in India time, and freezeToday moves only the clock: timers and MongoDB keep working', async () => {
    expect(new Date(2026, 3, 1).toISOString()).toBe(istIso('2026-04-01')); // TZ is pinned by jest.global-setup.ts
    freezeToday('2026-12-09');
    expect(new Date().toISOString()).toBe('2026-12-09T06:30:00.000Z');

    const client = await h.fx.client({ name: 'Frozen' });
    const found = await eventually(
      () => h.models.client.findById(client._id).lean(),
      (doc) => !!doc,
    );
    expect((found as any).name).toBe('Frozen');
    expect(new Date().toISOString()).toBe('2026-12-09T06:30:00.000Z'); // still frozen
  });
});
