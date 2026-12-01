/**
 * Bounded per-library caches of the reader's hot reads (shared/queryCache.js). The owner is the library router of one
 * generation, so an install / import / removal never serves a stale value; concurrent loads of one key are shared and
 * failures are retried on the next open.
 *
 *  - TOC: the built tree (+ the grouped topics view) of the last books whose table of contents was opened, so
 *    re-opening the drawer, switching tabs and coming back is instant (no spinner, no tree rebuild).
 *  - Commentary: the progressive loads (shared/commentaryLoad.js) of the last paragraphs shown in the drawer and
 *    their ‹ › neighbours, so stepping back, closing and reopening, or follow mode returning to a paragraph is
 *    instant (a load paused by stepping away resumes where it stopped).
 */
import { createCommentaryLoadCache } from '../../shared/commentaryLoad';
import { createQueryCache } from '../../shared/queryCache';

export const tocCache = createQueryCache<unknown>({ maxEntries: 24 });
export const commentaryLoads = createCommentaryLoadCache({ maxEntries: 48 });
