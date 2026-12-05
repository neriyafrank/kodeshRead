/**
 * Reader return stack ("חזרה" after "פתח בספר"): the commentary drawer's "פתח בספר" (a commentary block, a parallel, a
 * long-press "פתח בספר") switches the Reader to another tab; Android Back / the in-reader "חזרה" pill then returns to
 * the tab (and reading line) it came from, one step per press, before Back leaves the Reader as it always did.
 *
 * In-session only (src/state/readerReturnStore.ts, not persisted; cleared when the Reader unmounts or a library is
 * published). Pure: self-tested in scripts/selftest.js.
 *
 * An entry is { tabId, bookId, bookTitle, line }: where the reader was when it jumped away.
 */
'use strict';

const MAX_RETURNS = 20;

/** Records the spot `from` before a jump to `to` ({ bookId, line }); a jump that does not leave it adds nothing. */
function pushReturn(stack, from, to) {
  const list = Array.isArray(stack) ? stack : [];
  if (!from || from.tabId == null || !Number.isFinite(from.bookId)) return list;
  const line = Math.max(1, Math.floor(Number(from.line) || 1));
  if (to && to.bookId === from.bookId && Math.max(1, Math.floor(Number(to.line) || 1)) === line) return list;
  const entry = { tabId: from.tabId, bookId: from.bookId, bookTitle: from.bookTitle || '', line };
  const top = list[list.length - 1];
  if (top && top.tabId === entry.tabId && top.bookId === entry.bookId && top.line === entry.line) return list;
  return [...list, entry].slice(-MAX_RETURNS);
}

/**
 * What Back does now, given the tabs ({ tabs: [{ tabId, bookId, currentLineIndex }], activeTabId }):
 *   null                                   nothing to return to (Back behaves as before)
 *   { action: 'activate', tabId, entry, rest }  the origin tab, still at its saved line (restored exactly, pixel offset too)
 *   { action: 'jump', tabId, line, entry, rest } the origin tab moved since (same-book jump / reused tab): back to the line
 * Entries whose tab was closed meanwhile (or now holds another book) are skipped: the user dismissed that place.
 */
function returnPlan(stack, state) {
  const list = Array.isArray(stack) ? stack.slice() : [];
  const tabs = (state && state.tabs) || [];
  while (list.length) {
    const entry = list.pop();
    const tab = tabs.find((t) => t.tabId === entry.tabId && t.bookId === entry.bookId);
    if (!tab) continue;
    const moved = tab.tabId === (state && state.activeTabId) || tab.currentLineIndex !== entry.line;
    return moved ? { action: 'jump', tabId: tab.tabId, line: entry.line, entry, rest: list } : { action: 'activate', tabId: tab.tabId, entry, rest: list };
  }
  return null;
}

/** The entry Back would return to (for the "חזרה" pill label), or null. */
function peekReturn(stack, state) {
  const plan = returnPlan(stack, state);
  return plan ? plan.entry : null;
}

module.exports = { MAX_RETURNS, pushReturn, returnPlan, peekReturn };
