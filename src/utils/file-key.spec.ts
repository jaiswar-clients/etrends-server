import { toFileKey, withFileKeys } from './file-key';

describe('toFileKey', () => {
  it('reduces an absolute /v1/files/ URL on any host to its decoded key', () => {
    expect(
      toFileKey('http://10.0.77.201:3000/v1/files/abc___252604005-Paytm.pdf'),
    ).toBe('abc___252604005-Paytm.pdf');
    expect(
      toFileKey('https://api.example.com/v1/files/abc___a%20b%23c.pdf'),
    ).toBe('abc___a b#c.pdf');
  });

  it('keeps bare keys, empty values and foreign URLs unchanged', () => {
    expect(toFileKey('abc___WNS-LARS&-LICM.pdf')).toBe(
      'abc___WNS-LARS&-LICM.pdf',
    );
    expect(toFileKey('')).toBe('');
    expect(toFileKey(null)).toBeNull();
    expect(toFileKey(undefined)).toBeUndefined();
    expect(toFileKey('https://drive.example.com/file/1')).toBe(
      'https://drive.example.com/file/1',
    );
  });
});

describe('withFileKeys', () => {
  it('normalizes only the named string fields and copies the object', () => {
    const input = {
      invoice_document: 'http://10.0.77.201:3000/v1/files/k___inv.pdf',
      purchase_order_document: 'k___po.pdf',
      status: 'paid',
    };
    const out = withFileKeys(input, [
      'invoice_document',
      'purchase_order_document',
    ]);
    expect(out).toEqual({
      invoice_document: 'k___inv.pdf',
      purchase_order_document: 'k___po.pdf',
      status: 'paid',
    });
    expect(out).not.toBe(input);
  });
});
