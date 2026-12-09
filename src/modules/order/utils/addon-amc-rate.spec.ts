import { resolveAddonAmcRate } from './addon-amc-rate';

// Client rule 2026-12-09: an add-on (licence, customization, additional service)
// without an AMC rate of its own uses the AMC rate of its ORDER.
describe('resolveAddonAmcRate', () => {
  it('uses a positive requested percentage as given, whatever the order rate is', () => {
    expect(resolveAddonAmcRate(10, 50_000, 20)).toEqual({
      percentage: 10,
      amount: 5_000,
    });
  });

  it('uses the order percentage when the add-on percentage is missing (undefined)', () => {
    expect(resolveAddonAmcRate(undefined, 50_000, 20)).toEqual({
      percentage: 20,
      amount: 10_000,
    });
  });

  it('uses the order percentage when the add-on percentage is null', () => {
    expect(resolveAddonAmcRate(null, 50_000, 20)).toEqual({
      percentage: 20,
      amount: 10_000,
    });
  });

  it('uses the order percentage when the add-on percentage is 0', () => {
    expect(resolveAddonAmcRate(0, 50_000, 20)).toEqual({
      percentage: 20,
      amount: 10_000,
    });
  });

  it.each([
    ['negative', -5],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['a string', '10'],
    ['an object', {}],
  ])(
    'uses the order percentage when the add-on percentage is not a positive number (%s)',
    (_label, requested) => {
      expect(resolveAddonAmcRate(requested, 1_000, 20)).toEqual({
        percentage: 20,
        amount: 200,
      });
    },
  );

  it('is 0% / 0 when neither the add-on nor the order has a rate (order percentage missing or 0)', () => {
    expect(resolveAddonAmcRate(undefined, 50_000, undefined)).toEqual({
      percentage: 0,
      amount: 0,
    });
    expect(resolveAddonAmcRate(0, 50_000, null)).toEqual({
      percentage: 0,
      amount: 0,
    });
    expect(resolveAddonAmcRate(0, 50_000, 0)).toEqual({
      percentage: 0,
      amount: 0,
    });
  });

  it('computes amount = cost x percentage / 100 without rounding', () => {
    const { percentage, amount } = resolveAddonAmcRate(undefined, 1_234.56, 7.5);
    expect(percentage).toBe(7.5);
    expect(amount).toBe((1_234.56 * 7.5) / 100); // 92.592, not rounded to 2 decimals
    expect(amount).not.toBe(92.59);
  });

  it('treats a missing or non-numeric cost as 0', () => {
    expect(resolveAddonAmcRate(10, undefined, 20)).toEqual({
      percentage: 10,
      amount: 0,
    });
    expect(resolveAddonAmcRate(undefined, NaN, 20)).toEqual({
      percentage: 20,
      amount: 0,
    });
  });
});
