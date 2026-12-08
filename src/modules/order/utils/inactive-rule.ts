import { ORDER_STATUS_ENUM } from '@/common/types/enums/order.enum';

/**
 * The "inactive date" rule, shared by every list, export, report and dashboard
 * card (client rule 2026-12-08, items #4 / #15 / #16).
 *
 * Data dated BEFORE the inactive date stays visible and counted; data dated on
 * or after it is excluded. Two things set an inactive date:
 *  - the order: the latest status_logs entry that moved it to 'inactive' or its
 *    cancelled_at, whichever is later. An order that is 'inactive' with neither
 *    (legacy rows) has no date on record and is inactive from the beginning.
 *  - the client: Client.inactive_date, which covers all of its orders.
 * When both exist the earlier one applies.
 */

/**
 * Inactive date of an order marked inactive without any date on record.
 * Shared by every caller, so it is frozen. Object.freeze alone does not stop a
 * Date's set* methods (they write an internal slot), so those are disabled too.
 */
export const INACTIVE_FROM_ALWAYS: Date = (() => {
  const date = new Date(0);
  for (const name of Object.getOwnPropertyNames(Date.prototype)) {
    if (name.startsWith('set')) {
      Object.defineProperty(date, name, { value: () => date.getTime() });
    }
  }
  return Object.freeze(date);
})();

export interface IInactiveOrderLike {
  status?: string | null;
  status_logs?: Array<{
    to?: string | null;
    date?: Date | string | null;
  }> | null;
  cancelled_at?: Date | string | null;
}

export const toValidDate = (value: unknown): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value as any);
  return Number.isNaN(date.getTime()) ? null : date;
};

/** Date from which the order itself is inactive; null while the order is not inactive. */
export const orderInactiveSince = (
  order?: IInactiveOrderLike | null,
): Date | null => {
  if (!order || order.status !== ORDER_STATUS_ENUM.INACTIVE) return null;
  let latest: Date | null = toValidDate(order.cancelled_at);
  for (const log of order.status_logs ?? []) {
    if (log?.to !== ORDER_STATUS_ENUM.INACTIVE) continue;
    const date = toValidDate(log.date);
    if (date && (!latest || date > latest)) latest = date;
  }
  return latest ?? INACTIVE_FROM_ALWAYS;
};

/**
 * Date from which an order's data stops counting: the earlier of the order's
 * own inactive date and its client's Inactive Date. Null = never inactive.
 */
export const inactiveSince = (
  order?: IInactiveOrderLike | null,
  clientInactiveDate?: unknown,
): Date | null => {
  const fromOrder = orderInactiveSince(order);
  const fromClient = toValidDate(clientInactiveDate);
  if (fromOrder && fromClient)
    return fromOrder < fromClient ? fromOrder : fromClient;
  return fromOrder ?? fromClient;
};

/** True when a row dated "on" falls on or after the inactive date. A row without a date counts as dated now. */
export const isInactiveOn = (since: Date | null, on?: unknown): boolean => {
  if (!since) return false;
  return (toValidDate(on) ?? new Date()) >= since;
};

/** Id string of a document reference: an id, an ObjectId or a populated document. */
export const refKey = (ref: unknown): string =>
  String((ref as any)?._id ?? ref);

/** Client id -> Inactive Date, for the clients that have one. Takes any list of client documents. */
export const clientInactiveDatesOf = (
  clients?: Array<{ _id?: unknown; inactive_date?: unknown }> | null,
): Map<string, Date> => {
  const dates = new Map<string, Date>();
  for (const client of clients ?? []) {
    const date = toValidDate(client?.inactive_date);
    if (client?._id && date) dates.set(String(client._id), date);
  }
  return dates;
};

/** Same as clientInactiveDatesOf, reading the clients that have an Inactive Date from the database. */
export const loadClientInactiveDates = async (clientModel: {
  find: (...args: any[]) => any;
}): Promise<Map<string, Date>> =>
  clientInactiveDatesOf(
    await clientModel.find({ inactive_date: { $ne: null } }).lean(),
  );

/**
 * Mongo condition for orders that still have data before "start": the order is
 * not inactive, or its inactive date is after "start". Orders that are inactive
 * with no date on record match none of the three branches, so they drop out of
 * every dated view (see INACTIVE_FROM_ALWAYS).
 */
export const orderActiveBeforeFilter = (start: Date) => ({
  $or: [
    { status: { $ne: ORDER_STATUS_ENUM.INACTIVE } },
    {
      status_logs: {
        $elemMatch: { to: ORDER_STATUS_ENUM.INACTIVE, date: { $gt: start } },
      },
    },
    { cancelled_at: { $gt: start } },
  ],
});
