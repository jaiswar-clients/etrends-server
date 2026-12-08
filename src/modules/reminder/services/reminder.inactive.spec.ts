// server/src/modules/reminder/services/reminder.inactive.spec.ts
import { ReminderService } from './reminder.service';

const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
const inDays = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000);

const orderOf = (client: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  _id: 'o1',
  status: 'active',
  client_id: { _id: 'c1', name: 'Acme', ...client },
  products: [{ name: 'Laser Audit' }],
  agreements: [{ _id: 'ag1', end: inDays(10), document: 'agreement.pdf' }],
  ...extra,
});

const build = (orders: any[]) => {
  const orderModel = {
    find: jest.fn(() => ({ populate: () => Promise.resolve(orders) })),
  };
  const service = new (ReminderService as any)(
    orderModel,
    {},
    {},
    {},
    logger,
    {},
    { get: () => 'team@example.com' },
    { get: (key: string) => key },
  ) as ReminderService;
  const shouldSkip = jest
    .spyOn(service as any, 'shouldSkipReminder')
    .mockResolvedValue(true); // stop before any e-mail is sent
  return { service, orderModel, shouldSkip };
};

describe('agreement expiry reminders and the inactive date rule', () => {
  it('skip clients whose Inactive Date has passed', async () => {
    const { service, shouldSkip } = build([
      orderOf({ inactive_date: new Date('2026-03-31') }),
    ]);

    await service.checkAgreementExpiryAndSendReminder();

    expect(shouldSkip).not.toHaveBeenCalled();
  });

  it('skip orders that are inactive today', async () => {
    const { service, shouldSkip } = build([
      orderOf(
        {},
        { status: 'inactive', status_logs: [{ to: 'inactive', date: new Date('2026-01-31') }] },
      ),
    ]);

    await service.checkAgreementExpiryAndSendReminder();

    expect(shouldSkip).not.toHaveBeenCalled();
  });

  it('still remind for active clients, including orders without a status', async () => {
    const { service, shouldSkip } = build([
      orderOf({ inactive_date: inDays(90) }),
      orderOf({}, { _id: 'o2', status: undefined }),
    ]);

    await service.checkAgreementExpiryAndSendReminder();

    expect(shouldSkip).toHaveBeenCalledTimes(2);
  });
});

// ---- AMC payment reminders ----

const DAY = 24 * 60 * 60 * 1000;

const amcOf = (
  payments: any[],
  client: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) => ({
  _id: 'a1',
  order_id: 'o1',
  amount: 1000,
  client_id: { _id: 'c1', name: 'Acme', point_of_contacts: [], ...client },
  products: [{ name: 'Laser Audit' }],
  payments,
  ...extra,
});

const inactiveOrderSince = (date: Date) => ({
  _id: 'o1',
  status: 'inactive',
  status_logs: [{ to: 'inactive', date }],
});
const activeOrder = { _id: 'o1', status: 'active' };

const buildAMC = (amcs: any[], orders: any[]) => {
  const orderModel = {
    find: jest.fn(() => ({ select: () => ({ lean: () => Promise.resolve(orders) }) })),
  };
  // find().populate() resolves to the AMCs, with or without .lean()
  const populated = () => Object.assign(Promise.resolve(amcs), { lean: () => Promise.resolve(amcs) });
  const amcModel = { find: jest.fn(() => ({ populate: populated })) };
  const service = new (ReminderService as any)(
    orderModel,
    amcModel,
    {},
    {},
    logger,
    {},
    { get: () => 'team@example.com' },
    { get: (key: string) => key },
  ) as ReminderService;
  const shouldSkip = jest.spyOn(service as any, 'shouldSkipReminder').mockResolvedValue(true);
  const sendEmail = jest.spyOn(service, 'sendReminderEmail1').mockResolvedValue('sent' as any);
  jest.spyOn(service as any, 'updateReminder').mockResolvedValue({});
  return { service, shouldSkip, sendEmail };
};

describe('AMC pending payment reminders and the inactive date rule', () => {
  // A pending payment that fell due 60 days ago
  const overdue = (extra: Record<string, unknown> = {}) => ({
    _id: 'p1',
    status: 'to_be_created',
    from_date: new Date(Date.now() - 60 * DAY),
    to_date: new Date(Date.now() + 305 * DAY),
    ...extra,
  });

  it('does not remind for a payment of an order that was inactive before its from_date', async () => {
    const { service, shouldSkip, sendEmail } = buildAMC(
      [amcOf([overdue()])],
      [inactiveOrderSince(new Date(Date.now() - 90 * DAY))],
    );

    await service.checkAMCPendingPaymentsAndSendReminder();

    expect(shouldSkip).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('does not remind for an inactive order without an inactive date on record', async () => {
    const { service, shouldSkip } = buildAMC(
      [amcOf([overdue()])],
      [{ _id: 'o1', status: 'inactive' }],
    );

    await service.checkAMCPendingPaymentsAndSendReminder();

    expect(shouldSkip).not.toHaveBeenCalled();
  });

  it('still reminds for a payment dated before the inactive date', async () => {
    const { service, shouldSkip } = buildAMC(
      [amcOf([overdue()])],
      [inactiveOrderSince(new Date(Date.now() - 30 * DAY))],
    );

    await service.checkAMCPendingPaymentsAndSendReminder();

    expect(shouldSkip).toHaveBeenCalledTimes(1);
    expect(shouldSkip).toHaveBeenCalledWith('c1-a1-p1');
  });

  it('does not remind when the client Inactive Date is before the payment from_date', async () => {
    const { service, shouldSkip } = buildAMC(
      [amcOf([overdue()], { inactive_date: new Date(Date.now() - 90 * DAY) })],
      [activeOrder],
    );

    await service.checkAMCPendingPaymentsAndSendReminder();

    expect(shouldSkip).not.toHaveBeenCalled();
  });

  it('still reminds for active clients and orders', async () => {
    const { service, shouldSkip } = buildAMC(
      [amcOf([overdue()], { inactive_date: new Date(Date.now() + 90 * DAY) })],
      [activeOrder],
    );

    await service.checkAMCPendingPaymentsAndSendReminder();

    expect(shouldSkip).toHaveBeenCalledWith('c1-a1-p1');
  });

  it('builds the reminder from the payment dated before the inactive date, not a later one', async () => {
    const { service, shouldSkip, sendEmail } = buildAMC(
      [
        amcOf([
          overdue(), // p1, due 60 days ago: after the inactive date
          overdue({ _id: 'p0', from_date: new Date(Date.now() - 425 * DAY), to_date: new Date(Date.now() - 60 * DAY) }),
        ]),
      ],
      [inactiveOrderSince(new Date(Date.now() - 90 * DAY))],
    );
    shouldSkip.mockResolvedValue(false);

    await service.checkAMCPendingPaymentsAndSendReminder();

    expect(shouldSkip).toHaveBeenCalledWith('c1-a1-p0');
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][3].amc.overdue).toBeGreaterThanOrEqual(425);
  });
});

describe('AMC upcoming payment reminders and the inactive date rule', () => {
  // The payment falls due on the 15th of next month, as the cron computes "next month"
  const nextMonth = new Date();
  nextMonth.setMonth(nextMonth.getMonth() + 1);
  const dueDate = new Date(nextMonth.getFullYear(), nextMonth.getMonth(), 15);
  const upcoming = () => ({
    _id: 'p1',
    status: 'to_be_created',
    from_date: dueDate,
    to_date: new Date(dueDate.getTime() + 365 * DAY),
  });

  it('does not remind for a payment of an order that was inactive before its from_date', async () => {
    const { service, shouldSkip, sendEmail } = buildAMC(
      [amcOf([upcoming()])],
      [inactiveOrderSince(new Date(dueDate.getTime() - 10 * DAY))],
    );

    await service.checkAMCUpcomingPaymentsAndSendReminder();

    expect(shouldSkip).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('still reminds for a payment dated before the inactive date', async () => {
    const { service, shouldSkip } = buildAMC(
      [amcOf([upcoming()])],
      [inactiveOrderSince(new Date(dueDate.getTime() + 10 * DAY))],
    );

    await service.checkAMCUpcomingPaymentsAndSendReminder();

    expect(shouldSkip).toHaveBeenCalledTimes(1);
    expect(shouldSkip).toHaveBeenCalledWith('c1-a1-p1');
  });

  it('does not remind when the client Inactive Date is before the payment from_date', async () => {
    const { service, shouldSkip } = buildAMC(
      [amcOf([upcoming()], { inactive_date: new Date(dueDate.getTime() - 10 * DAY) })],
      [activeOrder],
    );

    await service.checkAMCUpcomingPaymentsAndSendReminder();

    expect(shouldSkip).not.toHaveBeenCalled();
  });

  it('still reminds when the client Inactive Date is after the payment from_date', async () => {
    const { service, shouldSkip } = buildAMC(
      [amcOf([upcoming()], { inactive_date: new Date(dueDate.getTime() + 10 * DAY) })],
      [activeOrder],
    );

    await service.checkAMCUpcomingPaymentsAndSendReminder();

    expect(shouldSkip).toHaveBeenCalledWith('c1-a1-p1');
  });
});
