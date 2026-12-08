import { toAmcStartDate } from './amc-start-date';

describe('toAmcStartDate', () => {
  it('returns null when no AMC start date was entered', () => {
    for (const v of [null, undefined, '', 'not a date']) {
      expect(toAmcStartDate(v)).toBeNull();
    }
  });

  it('treats the Unix epoch (what new Date(null) gives) as not entered', () => {
    expect(toAmcStartDate('1970-01-01T00:00:00.000Z')).toBeNull();
    expect(toAmcStartDate(new Date(0))).toBeNull();
    expect(toAmcStartDate(0)).toBeNull();
  });

  it('returns a real date unchanged', () => {
    expect(toAmcStartDate('2026-11-30T18:30:00.000Z')).toEqual(
      new Date('2026-11-30T18:30:00.000Z'),
    );
    const d = new Date(2027, 0, 1);
    expect(toAmcStartDate(d)?.getTime()).toBe(d.getTime());
  });
});
