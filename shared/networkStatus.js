/**
 * Offline detection for user-facing messages (pure, no React Native imports).
 *
 * A request made without a connection fails with a platform message the user cannot read
 * ("Network request failed" on React Native, "Failed to fetch" in a browser, "fetch failed" + ENOTFOUND in node,
 * "Unable to resolve host" from OkHttp ...). `isOfflineError` recognizes those (and `navigator.onLine === false`);
 * the settings screen then says plainly that there is no internet connection instead of showing the raw error.
 */

const OFFLINE_PATTERNS = [
  /network request failed/i,
  /failed to fetch/i,
  /fetch failed/i,
  /networkerror/i,
  /network error/i,
  /load failed/i, // Safari
  /internet connection appears to be offline/i,
  /unable to resolve host/i,
  /no address associated/i,
  /unknownhost/i,
  /network is unreachable/i,
  /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH)\b/,
  /software caused connection abort/i,
  /timed? ?out/i,
  /\boffline\b/i,
  // The app's own Hebrew wording of a failed request (src/services/bookLibrary.ts timedFetch).
  /אין חיבור/,
  /ארכה יותר מדי/,
];

const OFFLINE_TITLE = 'אין חיבור לאינטרנט';
const OFFLINE_BODY = 'הספרים שכבר במכשיר זמינים כרגיל. כדי להוריד ספרים או לבדוק עדכונים, התחברו לאינטרנט ונסו שוב.';
/** One line, for messages composed into another sentence. */
const OFFLINE_MESSAGE = 'אין חיבור לאינטרנט. התחברו לרשת ונסו שוב.';

function textsOf(e, depth) {
  if (e == null || depth > 3) return [];
  if (typeof e === 'string') return [e];
  const out = [];
  if (typeof e.message === 'string') out.push(e.message);
  if (typeof e.code === 'string') out.push(e.code);
  if (typeof e.diagnostic === 'string') out.push(e.diagnostic);
  if (e.cause) out.push(...textsOf(e.cause, depth + 1));
  if (!out.length) out.push(String(e));
  return out;
}

/** Does the browser / runtime say it is offline? (`navigator.onLine === false`; unknown = online.) */
function deviceReportsOffline(nav) {
  const n = nav === undefined ? (typeof navigator !== 'undefined' ? navigator : null) : nav;
  return !!n && n.onLine === false;
}

/**
 * Is this failure a missing / lost connection (not a server answer such as 404, not a bad file)?
 * @param {unknown} e an Error, a message string, or anything thrown
 * @param {{ navigator?: { onLine?: boolean } | null }} [opts] injected for tests
 */
function isOfflineError(e, opts) {
  if (e && typeof e === 'object' && e.offline === true) return true;
  if (deviceReportsOffline(opts && 'navigator' in opts ? opts.navigator : undefined)) return true;
  return textsOf(e, 0).some((t) => OFFLINE_PATTERNS.some((re) => re.test(t)));
}

/** The message to show: the Hebrew offline line for a connection failure, else the error's own message. */
function friendlyErrorMessage(e, opts) {
  if (isOfflineError(e, opts)) return OFFLINE_MESSAGE;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** An Error marked as a connection failure (`isOfflineError` true), with the Hebrew message. */
function offlineError(cause) {
  const err = new Error(OFFLINE_MESSAGE);
  err.offline = true;
  if (cause !== undefined) err.cause = cause;
  return err;
}

module.exports = {
  OFFLINE_TITLE,
  OFFLINE_BODY,
  OFFLINE_MESSAGE,
  isOfflineError,
  friendlyErrorMessage,
  offlineError,
  deviceReportsOffline,
};
