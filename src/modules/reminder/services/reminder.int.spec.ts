import { useHarness } from '@test/support/harness';
import {
  DAY,
  daysAgo,
  daysFromNow,
  freezeToday,
  ist,
} from '@test/support/dates';

// Which orders and AMCs the internal team is reminded about. The mail service is
// a stub (h.mail.sendMail): no e-mail is ever sent from a test.
describe('Reminders (ReminderService)', () => {
  const h = useHarness();

  const seedPending = async (
    payments: any[],
    orderOver: any = {},
    clientOver: any = {},
  ) => {
    const product = await h.fx.product({
      name: 'Laser Audit',
      short_name: 'LARS',
    });
    const client = await h.fx.client({ name: 'Alpha Pharma', ...clientOver });
    const order = await h.fx.order(client, {
      products: [product._id],
      ...orderOver,
    });
    const amc = await h.fx.amc(client, order, payments);
    return { client, order, amc };
  };
  const storedReminders = () => h.models.reminder.collection.find({}).toArray();
  const mails = () => h.mail.sendMail.mock.calls.map((call) => call[0]);
  const MINUTE = 60 * 1000;

  describe('AMC payments overdue (checkAMCPendingPaymentsAndSendReminder)', () => {
    beforeEach(() => freezeToday('2026-12-09'));

    it('reminds the internal team once about an overdue to-be-created payment and records the reminder', async () => {
      const { client, amc } = await seedPending([
        h.fx.amcPayment('2025-10-10', '2026-10-10', 'paid', 200_000),
        h.fx.amcPayment('2026-10-10', '2027-10-10', 'to_be_created', 200_000),
      ]);

      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();

      expect(mails()).toHaveLength(1);
      expect(mails()[0]).toMatchObject({
        email: 'team@example.com',
        subject: 'AMC Payment Reminder Alert',
        template: 'amc-pending-reminder',
        context: {
          client: 'Alpha Pharma',
          product: 'Laser Audit',
          amc: { overdue: 60 },
        }, // 10 Oct to 9 Dec
      });
      const payment = (await h.fx.raw(h.models.amc, amc._id)).payments[1];
      const [reminder] = await storedReminders();
      expect(reminder).toMatchObject({
        reminder_id:
          String(client._id) +
          '-' +
          String(amc._id) +
          '-' +
          String(payment._id),
        to: 'team@example.com',
        status: 'sent',
        total_attempts: 1,
      });
    });

    it('does not repeat the same reminder on the next run', async () => {
      await seedPending([
        h.fx.amcPayment('2026-10-10', '2027-10-10', 'to_be_created', 200_000),
      ]);
      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();
      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();
      expect(mails()).toHaveLength(1);
      expect(await storedReminders()).toHaveLength(1);
    });

    it('stays quiet for paid and proforma payments and for a payment that is not due yet', async () => {
      await seedPending([
        h.fx.amcPayment('2025-10-10', '2026-10-10', 'paid', 200_000),
        h.fx.amcPayment('2026-10-10', '2027-10-10', 'proforma', 200_000),
      ]);
      await seedPending([
        h.fx.amcPayment('2027-01-10', '2028-01-10', 'to_be_created', 200_000),
      ]);

      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();

      expect(mails()).toHaveLength(0);
    });

    it('only reminds about payments dated before the order went inactive', async () => {
      const inactiveFromAugust = {
        status: 'inactive',
        status_logs: [
          { from: 'active', to: 'inactive', date: ist('2026-08-01') },
        ],
      };
      // Inactive since 1 Aug: the 1 Jun payment is still owed, the 10 Oct one is not
      await seedPending(
        [
          h.fx.amcPayment('2026-06-01', '2026-10-10', 'to_be_created', 100_000),
          h.fx.amcPayment('2026-10-10', '2027-10-10', 'to_be_created', 100_000),
        ],
        inactiveFromAugust,
      );
      // Inactive since 1 Aug and its only pending payment starts after that: nothing is owed, no reminder
      await seedPending(
        [h.fx.amcPayment('2026-10-10', '2027-10-10', 'to_be_created', 100_000)],
        inactiveFromAugust,
        { name: 'Beta Logistics' },
      );

      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();

      expect(mails()).toHaveLength(1);
      expect(mails()[0].context.client).toBe('Alpha Pharma');
      expect(mails()[0].context.amc.overdue).toBe(191); // counted from 1 Jun, not from 10 Oct
    });
  });

  describe('reminder throttle: the same reminder is not sent again until more than 7 days after its last send', () => {
    // real clock: reminder rows carry real createdAt / updatedAt values
    const seedWithReminder = async (sentDaysAgo: {
      created: number;
      updated: number;
    }) => {
      const seeded = await seedPending([
        {
          ...h.fx.amcPayment(
            '2026-01-01',
            '2027-01-01',
            'to_be_created',
            200_000,
          ),
          from_date: daysAgo(60),
        },
      ]);
      const payment = (await h.fx.raw(h.models.amc, seeded.amc._id))
        .payments[0];
      await h.models.reminder.collection.insertOne({
        reminder_id:
          String(seeded.client._id) +
          '-' +
          String(seeded.amc._id) +
          '-' +
          String(payment._id),
        from: 'amc@example.com',
        to: 'team@example.com',
        subject: 'AMC Payment Reminder Alert',
        template: 'amc-pending-reminder',
        context: {},
        status: 'sent',
        total_attempts: 1,
        createdAt: daysAgo(sentDaysAgo.created),
        updatedAt: daysAgo(sentDaysAgo.updated),
      });
      return seeded;
    };

    it('waits more than 7 days from the LAST send, not from the first one', async () => {
      // Past behaviour: the check read createdAt, so after the first week the team was mailed on every run (every 5 hours)
      await seedWithReminder({ created: 30, updated: 2 });
      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();
      expect(mails()).toHaveLength(0);
    });

    it('sends again once more than 7 days have passed since the last send, counts the attempt and records the new send time', async () => {
      await seedWithReminder({ created: 30, updated: 9 });
      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();
      expect(mails()).toHaveLength(1);
      const [reminder] = await storedReminders();
      expect(reminder.total_attempts).toBe(2);
      // updatedAt is the time of the last send (the throttle counts from it); createdAt stays the first send
      expect(Date.now() - reminder.updatedAt.getTime()).toBeLessThan(MINUTE);
      expect(Date.now() - reminder.createdAt.getTime()).toBeGreaterThan(
        29 * DAY,
      );
      expect(Date.now() - reminder.createdAt.getTime()).toBeLessThan(31 * DAY);

      // so the next run, moments later, stays quiet
      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();
      expect(mails()).toHaveLength(1);
      expect((await storedReminders())[0].total_attempts).toBe(2);
    });

    it('counts whole days since the last send: still quiet at 7.5 days, sent again at 8.1 days', async () => {
      // Current behaviour: the check skips while floor(days) <= 7, so "more than 7 days"
      // means the next send is 8 full days after the last one.
      await seedWithReminder({ created: 30, updated: 7.5 });
      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();
      expect(mails()).toHaveLength(0);

      // the same reminder, its last send now 8.1 days ago
      await h.models.reminder.collection.updateOne(
        {},
        { $set: { updatedAt: daysAgo(8.1) } },
      );
      await h.reminderService.checkAMCPendingPaymentsAndSendReminder();
      expect(mails()).toHaveLength(1);
    });
  });

  describe('agreement expiry (checkAgreementExpiryAndSendReminder)', () => {
    it('reminds only for an active order whose last agreement ends within the next month', async () => {
      const { fx } = h;
      const product = await fx.product({
        name: 'Laser Audit',
        short_name: 'LARS',
      });
      const agreement = (endsInDays: number) => [
        {
          start: daysAgo(300),
          end: daysFromNow(endsInDays),
          document: 'k___agreement.pdf',
        },
      ];
      const make = async (
        name: string,
        orderOver: any,
        clientOver: any = {},
      ) => {
        const client = await fx.client({ name, ...clientOver });
        await fx.order(client, { products: [product._id], ...orderOver });
      };
      await make('Ends in 10 days', { agreements: agreement(10) });
      await make('Ends in 45 days', { agreements: agreement(45) });
      await make('Ended 5 days ago', { agreements: agreement(-5) });
      await make('No agreement', {});
      await make('Inactive order', {
        agreements: agreement(10),
        status: 'inactive',
        status_logs: [{ from: 'active', to: 'inactive', date: daysAgo(30) }],
      });
      await make(
        'Inactive client',
        { agreements: agreement(10) },
        { inactive_date: daysAgo(30) },
      );

      await h.reminderService.checkAgreementExpiryAndSendReminder();

      expect(mails()).toHaveLength(1);
      expect(mails()[0]).toMatchObject({
        template: 'agreement-expiry-reminder',
        subject: 'Agreement Expiry Reminder Alert',
        context: { client: 'Ends in 10 days' },
      });
    });
  });

  describe('upcoming AMC payments (checkAMCUpcomingPaymentsAndSendReminder)', () => {
    it('reminds about to-be-created payments that start next month, not this month or the month after', async () => {
      freezeToday('2026-12-09');
      await seedPending(
        [h.fx.amcPayment('2027-01-05', '2028-01-05', 'to_be_created', 200_000)],
        {},
        { name: 'Due next month' },
      );
      await seedPending(
        [h.fx.amcPayment('2026-12-20', '2027-12-20', 'to_be_created', 200_000)],
        {},
        { name: 'Due this month' },
      );
      await seedPending(
        [h.fx.amcPayment('2027-02-05', '2028-02-05', 'to_be_created', 200_000)],
        {},
        { name: 'Due in two months' },
      );

      await h.reminderService.checkAMCUpcomingPaymentsAndSendReminder();

      expect(mails()).toHaveLength(1);
      expect(mails()[0]).toMatchObject({
        template: 'amc-upcoming-reminder',
        email: 'team@example.com',
        context: { client: 'Due next month' },
      });
    });
  });
});
