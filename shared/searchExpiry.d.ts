export const QUERY_TTL_MS: number;
export function isQueryExpired(queryAt: number | null | undefined, now: number, ttl?: number): boolean;
export function expireQueryPatch<S extends { query?: string; queryAt?: number; advanced?: { fields?: { query?: string } } }>(
  state: S | null | undefined,
  now: number,
  ttl?: number,
): Partial<S> | null;
