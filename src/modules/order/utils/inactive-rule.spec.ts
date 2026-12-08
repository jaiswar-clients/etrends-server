// server/src/modules/order/utils/inactive-rule.spec.ts
import {
  INACTIVE_FROM_ALWAYS,
  clientInactiveDatesOf,
  inactiveSince,
  isInactiveOn,
  loadClientInactiveDates,
  orderActiveBeforeFilter,
  orderInactiveSince,
  refKey,
} from './inactive-rule';

const d = (iso: string) => new Date(iso);

describe('orderInactiveSince', () => {
  it('is null while the order is active or has no status', () => {
    expect(orderInactiveSince(null)).toBeNull();
    expect(orderInactiveSince({ status: 'active' })).toBeNull();
    expect(orderInactiveSince({})).toBeNull();
    // an order that was re-activated is active again, whatever its history
    expect(
      orderInactiveSince({
        status: 'active',
        status_logs: [{ to: 'inactive', date: d('2025-01-01') }],
        cancelled_at: d('2025-01-01'),
      }),
    ).toBeNull();
  });

  it('uses the latest status log that moved the order to inactive', () => {
    expect(
      orderInactiveSince({
        status: 'inactive',
        status_logs: [
          { to: 'inactive', date: d('2024-03-31') },
          { to: 'active', date: d('2024-09-30') },
          { to: 'inactive', date: d('2025-06-30') },
        ],
      }),
    ).toEqual(d('2025-06-30'));
  });

  it('falls back to cancelled_at, and takes the later of the two when both exist', () => {
    expect(
      orderInactiveSince({ status: 'inactive', cancelled_at: d('2026-02-10') }),
    ).toEqual(d('2026-02-10'));
    expect(
      orderInactiveSince({
        status: 'inactive',
        status_logs: [{ to: 'inactive', date: d('2026-02-09') }],
        cancelled_at: d('2026-02-10'),
      }),
    ).toEqual(d('2026-02-10'));
  });

  it('ignores log entries without a usable date', () => {
    expect(
      orderInactiveSince({
        status: 'inactive',
        status_logs: [
          { to: 'inactive', date: 'not a date' },
          { to: 'inactive' },
        ],
        cancelled_at: d('2026-02-10'),
      }),
    ).toEqual(d('2026-02-10'));
  });

  it('treats an inactive order with no date on record as inactive from the beginning', () => {
    expect(orderInactiveSince({ status: 'inactive' })).toBe(
      INACTIVE_FROM_ALWAYS,
    );
    expect(orderInactiveSince({ status: 'inactive', status_logs: [] })).toBe(
      INACTIVE_FROM_ALWAYS,
    );
  });

  it('shares one immutable "from the beginning" date', () => {
    expect(Object.isFrozen(INACTIVE_FROM_ALWAYS)).toBe(true);
    INACTIVE_FROM_ALWAYS.setTime(Date.now());
    INACTIVE_FROM_ALWAYS.setFullYear(2099);
    expect(INACTIVE_FROM_ALWAYS.getTime()).toBe(0);
  });
});

describe('inactiveSince', () => {
  const order = {
    status: 'inactive',
    status_logs: [{ to: 'inactive', date: d('2026-01-15') }],
  };

  it('takes the earlier of the order date and the client Inactive Date', () => {
    expect(inactiveSince(order, d('2026-03-31'))).toEqual(d('2026-01-15'));
    expect(inactiveSince(order, '2025-11-30T00:00:00.000Z')).toEqual(
      d('2025-11-30'),
    );
  });

  it('uses the client Inactive Date alone for an active order', () => {
    expect(inactiveSince({ status: 'active' }, d('2026-03-31'))).toEqual(
      d('2026-03-31'),
    );
    expect(inactiveSince(null, d('2026-03-31'))).toEqual(d('2026-03-31'));
  });

  it('is null when neither the order nor the client is inactive', () => {
    expect(inactiveSince({ status: 'active' })).toBeNull();
    expect(inactiveSince({ status: 'active' }, null)).toBeNull();
    expect(inactiveSince({ status: 'active' }, 'garbage')).toBeNull();
  });
});

describe('isInactiveOn', () => {
  const since = d('2026-06-01');

  it('keeps rows dated before the inactive date and drops rows on or after it', () => {
    expect(isInactiveOn(since, d('2026-05-31'))).toBe(false);
    expect(isInactiveOn(since, d('2026-06-01'))).toBe(true);
    expect(isInactiveOn(since, '2027-01-01T00:00:00.000Z')).toBe(true);
  });

  it('never drops anything when there is no inactive date', () => {
    expect(isInactiveOn(null, d('2099-01-01'))).toBe(false);
  });

  it('treats a row without a date as dated today', () => {
    expect(isInactiveOn(d('2000-01-01'), undefined)).toBe(true);
    expect(isInactiveOn(d('2999-01-01'), undefined)).toBe(false);
  });

  it('drops every dated row of an order that is inactive from the beginning', () => {
    expect(isInactiveOn(INACTIVE_FROM_ALWAYS, d('2015-03-16'))).toBe(true);
  });
});

describe('client Inactive Dates', () => {
  const a = { _id: 'c1', inactive_date: d('2026-03-31') };
  const b = { _id: 'c2' };
  const c = { _id: 'c3', inactive_date: null };

  it('clientInactiveDatesOf keeps only clients with a real date', () => {
    const map = clientInactiveDatesOf([
      a,
      b,
      c,
      { _id: 'c4', inactive_date: 'nope' },
    ]);
    expect([...map.entries()]).toEqual([['c1', d('2026-03-31')]]);
    expect(clientInactiveDatesOf(undefined).size).toBe(0);
  });

  it('refKey reads an id, an ObjectId-like value or a populated document', () => {
    expect(refKey('c1')).toBe('c1');
    expect(refKey({ _id: 'c2', name: 'Acme' })).toBe('c2');
    expect(refKey({ toString: () => 'c3' })).toBe('c3');
  });

  it('loadClientInactiveDates asks only for clients that have a date', async () => {
    const find = jest.fn(() => ({ lean: () => Promise.resolve([a, b]) }));
    const map = await loadClientInactiveDates({ find });
    expect(find).toHaveBeenCalledWith({ inactive_date: { $ne: null } });
    expect([...map.keys()]).toEqual(['c1']);
  });
});

describe('orderActiveBeforeFilter', () => {
  it('matches orders that are not inactive or went inactive after the window start', () => {
    const start = d('2026-04-01');
    expect(orderActiveBeforeFilter(start)).toEqual({
      $or: [
        { status: { $ne: 'inactive' } },
        {
          status_logs: { $elemMatch: { to: 'inactive', date: { $gt: start } } },
        },
        { cancelled_at: { $gt: start } },
      ],
    });
  });
});
