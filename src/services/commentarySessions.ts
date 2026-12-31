/**
 * The commentary drawer's per-paragraph loads (shared/commentaryLoad.js), shared by the drawer (CommentaryPane) and the
 * reader's background preload (BookReader + shared/commentaryPreload.js):
 *  - one cached session per paragraph and library generation (readerCaches.commentaryLoads);
 *  - one registry of the paragraphs wanted right now (`commentaryLive`): the drawer's paragraph + ‹ › neighbours and the
 *    preload's targets. A session pauses at its next SQL statement once nobody wants it, and resumes when the drawer or
 *    the preload asks again (a session is shared: it never stays bound to the owner that created it);
 *  - the same first-frame priority (shared/commentaryLoad.js framePriority over the drawer preferences of the moment),
 *    so a preloaded paragraph opens with exactly the cards the drawer would open.
 */
import { createCommentaryLoad, createLiveKeys, framePriority, type CommentaryLoad } from '../../shared/commentaryLoad';
import { findParallels } from '../../shared/parallelWorks';
import type { LibraryDb } from '../../shared/sources';
import { runAfterRender } from '../lib/perf';
import { useCommentaryPrefs } from '../state/commentaryStore';
import { commentaryLoads } from './readerCaches';

/** Paragraph keys (`bookId:line`) wanted right now, by the open drawer and the reader's background preload. */
export const commentaryLive = createLiveKeys();

export const commentaryKey = (bookId: number, line: number) => `${bookId}:${line}`;

/**
 * Resolves once the frame that is being rendered has painted (phase 2 of a load never competes with it).
 * e2e: `globalThis.__KODESHREAD_COMMENTARY_DELAY_MS__` holds phase 2 back that long (the first frame can be inspected).
 */
export const afterFrame = () =>
  new Promise<void>((resolve) =>
    runAfterRender(() => {
      const hold = (globalThis as { __KODESHREAD_COMMENTARY_DELAY_MS__?: number }).__KODESHREAD_COMMENTARY_DELAY_MS__;
      if (hold && hold > 0) setTimeout(resolve, hold);
      else resolve();
    }),
  );

/** The (cached, per library generation) progressive load of one paragraph. */
export function commentarySession(adapter: LibraryDb, bookId: number, line: number, bookTitle?: string): CommentaryLoad {
  const k = commentaryKey(bookId, line);
  return commentaryLoads.ensure(adapter, k, () =>
    createCommentaryLoad(adapter, bookId, line, {
      isStale: () => !commentaryLive.has(k),
      // Parallel works (shared/parallelWorks.js): resolved from the TOCs, after the commentaries' first frame.
      parallels: () => findParallels(adapter, bookId, line),
      prioritize: (skeleton) => {
        const p = useCommentaryPrefs.getState();
        return framePriority(skeleton, { bookTitle, pinned: p.pinned, selection: p.selection, expanded: p.expanded });
      },
      parallelsFirst: () => useCommentaryPrefs.getState().selection.some((x) => x.startsWith('parallel:')),
      yieldFn: afterFrame,
    }),
  );
}
