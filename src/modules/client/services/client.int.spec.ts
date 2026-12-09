import { useHarness } from '@test/support/harness';
import { freezeToday, ist } from '@test/support/dates';

// Clients page, client stats, delete guard, auditor counts and profit, on
// production-shaped data (orders point at their client by a string id).
describe('Clients (ClientService)', () => {
  const h = useHarness();

  const old = { createdAt: ist('2020-01-01') }; // so "created in the FY" does not make every client active
  const names = (result: { clients: any[] }) =>
    result.clients.map((c) => c.name).sort();
  const inactiveSince = (date: string) => ({
    status: 'inactive',
    status_logs: [{ from: 'active', to: 'inactive', date: ist(date) }],
  });

  describe('list, status and paging', () => {
    it('lists non-deleted, non-parent clients and pages them with the right totals', async () => {
      for (let i = 1; i <= 12; i++)
        await h.fx.client({ name: 'Client ' + String(i).padStart(2, '0') });
      await h.fx.client({ name: 'Parent Co', is_parent_company: true });
      const removed = await h.fx.client({ name: 'Removed' });
      await h.fx.softDelete(h.models.client, removed._id);

      const page1 = await h.clientService.getAllClients(1, 5);
      const page3 = await h.clientService.getAllClients(3, 5);

      expect(page1.pagination).toEqual({
        total: 12,
        page: 1,
        limit: 5,
        pages: 3,
        hasNextPage: true,
        hasPreviousPage: false,
      });
      expect(page1.clients).toHaveLength(5);
      expect(page3.clients).toHaveLength(2);
      expect(page3.pagination).toMatchObject({
        hasNextPage: false,
        hasPreviousPage: true,
      });
      expect(
        (await h.clientService.getAllClients(1, 5, true)).clients,
      ).toHaveLength(12); // fetchAll
    });

    it('active / inactive follows the rule: Inactive Date reached, or orders exist and every one is inactive today', async () => {
      freezeToday('2026-12-09');
      const { fx } = h;
      await fx.client({ name: 'No orders' });
      const legacy = await fx.client({ name: 'Order without status' });
      await fx.order(legacy, { status: undefined });
      const allInactive = await fx.client({ name: 'All orders inactive' });
      await fx.order(allInactive, inactiveSince('2026-03-01'));
      await fx.order(allInactive, { status: 'inactive' }); // no date on record: inactive from the beginning
      const mixed = await fx.client({ name: 'One inactive, one active' });
      await fx.order(mixed, inactiveSince('2026-03-01'));
      await fx.order(mixed);
      const future = await fx.client({ name: 'Inactive from next year' });
      await fx.order(future, inactiveSince('2027-03-01'));
      await fx.client({
        name: 'Inactive Date passed',
        inactive_date: ist('2026-06-01'),
      });
      await fx.client({
        name: 'Inactive Date next year',
        inactive_date: ist('2027-06-01'),
      });

      const inactive = await h.clientService.getAllClients(1, 50, false, {
        status: 'inactive',
      });
      const active = await h.clientService.getAllClients(1, 50, false, {
        status: 'active',
      });

      expect(names(inactive)).toEqual([
        'All orders inactive',
        'Inactive Date passed',
      ]);
      expect(names(active)).toEqual([
        'Inactive Date next year',
        'Inactive from next year',
        'No orders',
        'One inactive, one active',
        'Order without status',
      ]);
      expect(await h.clientService.getClientStats({})).toEqual({
        active: 5,
        inactive: 2,
        total: 7,
      });
    });
  });

  describe('financial year filter', () => {
    const seedFy = async () => {
      const { fx } = h;
      const a = await fx.client({ name: 'A order purchased', ...old });
      await fx.order(a, { purchased_date: ist('2026-05-10') });
      const b = await fx.client({ name: 'B term invoiced', ...old });
      await fx.order(b, {
        purchased_date: ist('2023-04-01'),
        payment_terms: [fx.orderTerm('Advance', 1, 'invoice', '2026-06-01')],
      });
      const c = await fx.client({ name: 'C AMC period', ...old });
      const orderC = await fx.order(c, { purchased_date: ist('2023-04-01') });
      await fx.amc(c, orderC, [
        fx.amcPayment('2026-01-01', '2027-01-01', 'paid', 1),
      ]);
      const d = await fx.client({ name: 'D licence', ...old });
      const orderD = await fx.order(d, { purchased_date: ist('2023-04-01') });
      await fx.license(orderD, { purchase_date: ist('2026-08-01') });
      await fx.client({
        name: 'E created in the FY',
        createdAt: ist('2026-07-01'),
      });
      const f = await fx.client({ name: 'F nothing in the FY', ...old });
      const orderF = await fx.order(f, { purchased_date: ist('2024-04-01') });
      await fx.amc(f, orderF, [
        fx.amcPayment('2024-01-01', '2025-01-01', 'paid', 1),
      ]);
      const g = await fx.client({ name: 'G inactive before the FY', ...old });
      await fx.order(g, {
        purchased_date: ist('2026-05-20'),
        ...inactiveSince('2026-01-15'),
      });
      return { a, b, c, d };
    };

    it('keeps the clients with an order, an invoiced term, an AMC period or a licence in the FY, or created in it, before any inactive date', async () => {
      await seedFy();
      const result = await h.clientService.getAllClients(1, 50, false, {
        financialYear: 2026,
      });
      expect(names(result)).toEqual([
        'A order purchased',
        'B term invoiced',
        'C AMC period',
        'D licence',
        'E created in the FY',
      ]);
    });

    it('filters inside the query, so paging and totals cover the whole FY', async () => {
      await seedFy();
      const page2 = await h.clientService.getAllClients(2, 3, false, {
        financialYear: 2026,
      });
      expect(page2.pagination).toMatchObject({ total: 5, pages: 2, page: 2 });
      expect(page2.clients).toHaveLength(2);
      expect(
        await h.clientService.getClientStats({ financialYear: 2026 }),
      ).toMatchObject({ total: 5 });
    });

    it('a client the Clients page lists for an FY has an order on the Purchases page for the same FY', async () => {
      const { a, b, c, d } = await seedFy();
      for (const client of [a, b, c, d]) {
        const purchases = await h.orderService.loadAllOrdersWithAttributes(
          1,
          10,
          {
            clientId: String(client._id),
            startDate: ist('2026-04-01'),
            endDate: new Date(2027, 2, 31, 23, 59, 59, 999),
          },
        );
        expect([client.name, purchases.pagination.total]).toEqual([
          client.name,
          1,
        ]);
      }
    });
  });

  describe('deleteClient', () => {
    it('refuses while the client has orders and deletes nothing; after its orders are deleted the client is soft-deleted', async () => {
      h.allowErrors();
      const client = await h.fx.client();
      const order = await h.fx.order(client);
      await h.fx.amc(client, order);

      await expect(
        h.clientService.deleteClient(String(client._id)),
      ).rejects.toMatchObject({ status: 400 });
      expect(await h.fx.raw(h.models.order, order._id)).not.toBeNull();
      expect((await h.fx.raw(h.models.client, client._id)).deleted).toBe(false);

      await h.orderService.deleteOrderById(String(order._id));
      await expect(
        h.clientService.deleteClient(String(client._id)),
      ).resolves.toMatchObject({ deletedId: String(client._id) });

      expect((await h.fx.raw(h.models.client, client._id)).deleted).toBe(true); // soft delete: the row is kept
      expect((await h.clientService.getAllClients(1, 10)).clients).toHaveLength(
        0,
      );
    });
  });

  describe('deleteClient: parent company', () => {
    it('refuses a parent company that still has child companies and deletes nothing; once the child is deleted the parent can go', async () => {
      h.allowErrors();
      const parent = await h.fx.client({
        name: 'Group Holdings',
        is_parent_company: true,
      });
      const child = await h.fx.client({
        name: 'Group Subsidiary',
        parent_company_id: parent._id,
      });
      await h.models.client.updateOne(
        { _id: parent._id },
        { $push: { child_companies: child._id } },
      );

      await expect(
        h.clientService.deleteClient(String(parent._id)),
      ).rejects.toMatchObject({
        status: 400,
        message:
          'Cannot delete parent company with existing child companies. Please delete or reassign child companies first.',
      });
      expect((await h.fx.raw(h.models.client, parent._id)).deleted).toBe(false);
      expect((await h.fx.raw(h.models.client, child._id)).deleted).toBe(false);

      // deleting the child takes it off the parent's list, which frees the parent
      await h.clientService.deleteClient(String(child._id));
      expect(
        (await h.fx.raw(h.models.client, parent._id)).child_companies,
      ).toEqual([]);
      await expect(
        h.clientService.deleteClient(String(parent._id)),
      ).resolves.toMatchObject({ deletedId: String(parent._id) });
      expect((await h.fx.raw(h.models.client, parent._id)).deleted).toBe(true);
    });
  });

  describe('auditor counts', () => {
    it('base seats of active orders plus licences bought on them; inactive and deleted orders, deleted licences and other clients do not count', async () => {
      const { fx } = h;
      const client = await fx.client({ name: 'WNS' });
      const other = await fx.client({ name: 'Other' });
      const first = await fx.order(client, {
        licenses_with_base_price: 10,
        purchased_date: ist('2026-04-10'),
      });
      await fx.license(first, {
        total_license: 3,
        purchase_date: ist('2026-06-01'),
      });
      await fx.license(first, {
        total_license: 2,
        purchase_date: ist('2026-05-01'),
      });
      const deletedLicence = await fx.license(first, { total_license: 7 });
      await fx.softDelete(h.models.license, deletedLicence._id);
      // an old licence row that points at its order with an ObjectId
      const legacy = await fx.license(first, {
        total_license: 1,
        purchase_date: ist('2026-07-01'),
      });
      await h.models.license.collection.updateOne(
        { _id: legacy._id },
        { $set: { order_id: first._id } },
      );
      const inactive = await fx.order(client, {
        licenses_with_base_price: 5,
        status: 'inactive',
      });
      await fx.license(inactive, { total_license: 4 });
      const deletedOrder = await fx.order(client, {
        licenses_with_base_price: 100,
      });
      await fx.softDelete(h.models.order, deletedOrder._id);
      await fx.order(other, { licenses_with_base_price: 50 });

      const counts = await h.clientService.getAuditorCounts(
        [String(client._id)],
        true,
      );
      const mine: any = counts.get(String(client._id));

      expect([mine.base, mine.additional, mine.total]).toEqual([10, 6, 16]);
      expect(mine.details.map((d: any) => [d.source, d.count])).toEqual([
        ['New Order', 10], // 10 Apr
        ['Additional License', 2], // 1 May
        ['Additional License', 3], // 1 Jun
        ['Additional License', 1], // 1 Jul
      ]);
      const listed = (
        await h.clientService.getAllClients(1, 10, false, { clientName: 'WNS' })
      ).clients[0];
      expect(listed.auditor_count).toEqual({
        base: 10,
        additional: 6,
        total: 16,
      });
    });
  });

  describe('getProfitFromClient', () => {
    it('adds the base cost, customizations, licences and services; the balance is what is not invoiced or paid; the first AMC payment is not counted', async () => {
      const { fx } = h;
      const client = await fx.client();
      const order = await fx.order(client, {
        base_cost: 1_000_000,
        training_and_implementation_cost: 50_000,
        payment_terms: [
          fx.orderTerm('Advance', 300_000, 'paid', '2026-04-12'),
          fx.orderTerm('Delivery', 200_000, 'invoice', '2026-06-15'),
          fx.orderTerm('Go-live', 500_000, 'to_be_created'),
        ],
      });
      const customization = await fx.customization(order, { cost: 100_000 });
      const licence = await fx.license(order, { total_license: 3 }); // 3 x 10,000
      const service = await fx.additionalService(order, { cost: 20_000 });
      await fx.attachAddOns(order, {
        customizations: [customization],
        licenses: [licence],
        additional_services: [service],
      });
      await fx.amc(client, order, [
        fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
        fx.amcPayment('2026-04-01', '2027-04-01', 'paid', 200_000),
        fx.amcPayment('2027-04-01', '2028-04-01', 'to_be_created', 200_000),
      ]);
      await fx.order(client, { base_cost: 100_000 }); // an order without an AMC

      const profit = await h.clientService.getProfitFromClient(
        String(client._id),
      );

      // Current behaviour, pending a product decision: total_profit and revenue_breakdown exclude training_and_implementation_cost while balance includes it.
      expect(profit.total_profit).toBe(
        1_000_000 + 100_000 + 30_000 + 20_000 + 100_000,
      );
      expect(profit.revenue_breakdown).toEqual({
        base_cost: 1_100_000,
        customizations: 100_000,
        licenses: 30_000,
        additional_services: 20_000,
        amc: 200_000, // one paid payment after the first
      });
      expect(profit.total_amc_collection).toBe(200_000);
      // (1,000,000 + 50,000 + 100,000 + 30,000 + 20,000) - (300,000 + 200,000) + 100,000 (the second order)
      expect(profit.balance).toBe(700_000 + 100_000);
      expect(profit.orders).toHaveLength(2);
    });
  });
});
