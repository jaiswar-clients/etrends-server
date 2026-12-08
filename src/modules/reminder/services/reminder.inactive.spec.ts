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
