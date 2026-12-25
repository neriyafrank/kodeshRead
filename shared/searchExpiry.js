'use strict';
/**
 * The last full-text query is kept so a search screen reopens where the user left it, but only for a while: a query
 * typed days ago is rarely the next search, and finding it still in the field gets in the way. After QUERY_TTL_MS
 * without a change the query (Simple and Advanced) is cleared; the recent-queries list, the scope and the Advanced
 * options stay.
 */

/** How long the last query stays in the field after it was last changed. */
const QUERY_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * True when a query last changed at `queryAt` has expired at `now`. A missing / invalid stamp (state saved by an older
 * version) is not expired: the stamp starts now instead, so an update never wipes a query the moment it lands.
 */
function isQueryExpired(queryAt, now, ttl = QUERY_TTL_MS) {
  if (typeof queryAt !== 'number' || !Number.isFinite(queryAt) || queryAt <= 0) return false;
  return now - queryAt >= ttl;
}

/**
 * The patch that applies the expiry to a search state ({ query, queryAt, advanced: { fields: { query } } }), or null
 * when nothing changes. An old state without a stamp gets one (now).
 */
function expireQueryPatch(state, now, ttl = QUERY_TTL_MS) {
  if (!state) return null;
  const hasQuery = !!String(state.query || '').trim() || !!String(state.advanced?.fields?.query || '').trim();
  const stamped = typeof state.queryAt === 'number' && Number.isFinite(state.queryAt) && state.queryAt > 0;
  if (!stamped) return hasQuery ? { queryAt: now } : null;
  if (!hasQuery || !isQueryExpired(state.queryAt, now, ttl)) return null;
  const patch = { query: '', queryAt: now };
  if (state.advanced) patch.advanced = { ...state.advanced, fields: { ...(state.advanced.fields || {}), query: '' } };
  return patch;
}

module.exports = { QUERY_TTL_MS, isQueryExpired, expireQueryPatch };
