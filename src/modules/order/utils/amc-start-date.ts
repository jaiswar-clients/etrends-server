/**
 * AMC start date from a request body or document, or null when it was not
 * really entered: missing, unparsable, or the Unix epoch (1970-01-01) that the
 * order form produced with `new Date(null)` for orders without an AMC start
 * date. Never store or schedule from such a placeholder.
 */
export const toAmcStartDate = (value: unknown): Date | null => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value as any);
  const time = date.getTime();
  return Number.isNaN(time) || time <= 0 ? null : date;
};
