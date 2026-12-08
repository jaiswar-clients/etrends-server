const FILES_MARKER = '/v1/files/';

/**
 * Bare storage key for a stored file reference. Older rows hold absolute URLs
 * built from a wrong APP_URL (e.g. http://10.0.77.201:3000/v1/files/<key>);
 * the key is the URL-decoded part after /v1/files/. Bare keys, empty values
 * and URLs that are not our file server are returned unchanged.
 */
export const toFileKey = <T extends string | null | undefined>(value: T): T => {
  if (!value || !/^https?:\/\//i.test(value)) return value;
  const markerIndex = value.indexOf(FILES_MARKER);
  if (markerIndex === -1) return value;
  const raw = value.slice(markerIndex + FILES_MARKER.length);
  try {
    return decodeURIComponent(raw) as T;
  } catch {
    return raw as T;
  }
};

/** Copy of `obj` with the named string fields reduced to bare file keys. */
export const withFileKeys = <T extends Record<string, any>>(
  obj: T,
  fields: string[],
): T => {
  if (!obj) return obj;
  const out: Record<string, any> = { ...obj };
  for (const field of fields) {
    if (typeof out[field] === 'string') out[field] = toFileKey(out[field]);
  }
  return out as T;
};
