/** One day in milliseconds. */
export const DAY = 24 * 60 * 60 * 1000;

/**
 * A calendar day (YYYY-MM-DD) at 00:00 India time: how the UI stores a date the
 * user picked. ist('2026-05-14') is 2026-05-13T18:30:00.000Z.
 */
export const ist = (day: string): Date => new Date(day + 'T00:00:00+05:30');

/**
 * The same instant as an ISO string: how Order.payment_terms[].invoice_date is
 * stored in production (a STRING, not a Date).
 */
export const istIso = (day: string): string => ist(day).toISOString();

export const daysAgo = (n: number): Date => new Date(Date.now() - n * DAY);
export const daysFromNow = (n: number): Date => new Date(Date.now() + n * DAY);

const EVERYTHING_BUT_DATE = [
  'hrtime',
  'nextTick',
  'performance',
  'queueMicrotask',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
  'setImmediate',
  'clearImmediate',
  'setInterval',
  'clearInterval',
  'setTimeout',
  'clearTimeout',
] as const;

/**
 * Freeze "today" (new Date() and Date.now()) at noon India time on the given
 * day. Only Date is faked: timers and I/O stay real, so MongoDB keeps working.
 * useHarness() restores the real clock after every test.
 */
export const freezeToday = (day: string): void => {
  jest.useFakeTimers({
    now: new Date(day + 'T12:00:00+05:30'),
    doNotFake: [...EVERYTHING_BUT_DATE],
  });
};

/**
 * Read until `done` is true (at most ~3 s). For work a service starts without
 * awaiting it. Counts attempts instead of reading the clock, so it also works
 * while freezeToday() is active.
 */
export const eventually = async <T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
): Promise<T> => {
  let value = await read();
  for (let attempt = 0; attempt < 60 && !done(value); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
};
