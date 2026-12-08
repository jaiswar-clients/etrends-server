import { toFileKey } from './file-key';
import { extractFileKey } from './misc';

const KEYS = [
  'k___WNS-LARS&-LICM.pdf',
  'k___a#b.pdf',
  'k___100%.pdf',
  'k___(1) é.pdf',
];

describe('extractFileKey', () => {
  it.each(KEYS)('decodes the key of an encoded file link: %s', (key) => {
    const link = `http://api.test/v1/files/${encodeURIComponent(key)}`;
    expect(extractFileKey(link)).toBe(key);
    expect(toFileKey(link)).toBe(key);
  });

  it('decodes the last path segment of any other absolute URL', () => {
    expect(extractFileKey('https://cdn.test/uploads/k___a%20b%26c.pdf')).toBe(
      'k___a b&c.pdf',
    );
  });

  it('keeps the raw last segment when it is not valid percent-encoding', () => {
    expect(extractFileKey('https://cdn.test/uploads/k___100%.pdf')).toBe(
      'k___100%.pdf',
    );
  });

  it('returns bare keys unchanged', () => {
    for (const key of KEYS) expect(extractFileKey(key)).toBe(key);
  });

  it('returns null for empty input', () => {
    expect(extractFileKey('')).toBeNull();
    expect(extractFileKey(null as any)).toBeNull();
    expect(extractFileKey(undefined as any)).toBeNull();
  });

  it('returns null for a link with no key', () => {
    expect(extractFileKey('http://api.test/v1/files/')).toBeNull();
    expect(extractFileKey('https://cdn.test/uploads/')).toBeNull();
  });
});
