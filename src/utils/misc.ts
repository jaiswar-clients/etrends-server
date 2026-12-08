import { toFileKey } from './file-key';

export const responseGenerator = (
  message?: string,
  data?: any,
  success: boolean = true,
) => {
  return {
    message,
    data,
    success,
  };
};

/**
 * Storage key for a stored file reference. Links built by StorageService.get
 * percent-encode the key, so the key is always decoded here; otherwise saving
 * an edited record would store "a%26b.pdf" for "a&b.pdf". Values that are not
 * URLs are assumed to be keys already and returned as they are.
 */
export const extractFileKey = (signedUrl: string) => {
  if (!signedUrl) return null;

  try {
    // Check if it's a valid URL
    new URL(signedUrl);
  } catch {
    // If not a valid URL, return as is assuming it's already a key
    return signedUrl;
  }

  // Our own file links: everything after /v1/files/, decoded
  if (/^https?:\/\//i.test(signedUrl) && signedUrl.includes('/v1/files/')) {
    return toFileKey(signedUrl) || null;
  }

  // Any other URL: everything after the last '/', decoded
  const parts = signedUrl.split('/');
  const last = parts[parts.length - 1];
  if (!last) return null;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
};

export function formatCurrency(value: number, precision?: number) {
  if (isNaN(value)) {
    return '0.00';
  }
  return value.toLocaleString('en-IN', {
    maximumFractionDigits: precision ?? 2,
    minimumFractionDigits: precision ?? 2,
    style: 'currency',
    currency: 'INR',
  });
}
