/**
 * Reader -> commentary auto-sync: which paragraph the open commentary drawer follows while the user scrolls the text.
 *
 * The synced paragraph is the first content row whose LAST text line is still fully visible below the top edge of the
 * reader viewport. As soon as scrolling down starts to clip that last line at the top edge, the next paragraph takes
 * over (it used to wait until the whole row, bottom padding included, had left the screen); scrolling back up restores
 * the paragraph the moment its last line is whole again.
 *
 * Geometry of a reader row (BookReader ParagraphView): `paddingVertical: ROW_PADDING_Y`, the text laid out with a fixed
 * line height (`textLineHeightPx(fontSize, multiplier)`: the Aa font size x the effective, vocalization-aware leading),
 * so in content coordinates the last line spans
 *     [top + height - paddingBottom - lineHeight, top + height - paddingBottom]
 * and it is fully visible while
 *     viewTop <= top + height - paddingBottom - lineHeight + epsilon.
 * `epsilon` (SYNC_CLIP_EPSILON_PX) absorbs sub-pixel rounding (Android dp <-> px, FlashList estimates), so a row that is
 * exactly at its threshold never flickers. A one-line verse landed by a jump (row top on the reading line, ANCHOR px
 * below the viewport top) or tapped is therefore kept until the user has scrolled ANCHOR + paddingTop + epsilon px.
 *
 * Non-content rows (headings: the book / chapter / daf titles) are never the synced row: a clipped paragraph hands over
 * to the next paragraph, past any heading in between. Pure: BookReader feeds it FlashList's measured layouts.
 */
'use strict';

/** Tolerance of the "last line fully visible" test, px. */
const SYNC_CLIP_EPSILON_PX = 3;
/** Vertical padding of a reader row (BookReader styles.row paddingVertical). */
const ROW_PADDING_Y = 6;

/** Line box of a reader paragraph: font size x effective line-height multiplier, rounded up (same as the rows). */
function textLineHeightPx(fontSize, multiplier) {
  return Math.ceil(fontSize * multiplier);
}

/** Content-coordinate y past which the top edge starts clipping the row's last line (the switch threshold). */
function lastLineThreshold({ top, height, paddingBottom = ROW_PADDING_Y, lineHeight, epsilon = SYNC_CLIP_EPSILON_PX }) {
  return top + height - paddingBottom - lineHeight + epsilon;
}

/** True while the row's last line is fully visible below `viewTop`. */
function lastLineVisible(viewTop, layout, lineHeight, paddingBottom = ROW_PADDING_Y, epsilon = SYNC_CLIP_EPSILON_PX) {
  return viewTop <= lastLineThreshold({ top: layout.y, height: layout.height, paddingBottom, lineHeight, epsilon });
}

/**
 * Index of the synced row, or -1 when no row is measured.
 *  - viewTop: top edge of the viewport in the rows' coordinates (scrollY minus the list header);
 *  - start: a hint near the answer (FlashList's first visible index); the walk goes back over rows still on screen
 *    and forward over clipped / non-content rows, so a stale hint costs a few steps, never a wrong answer;
 *  - layoutOf(i) -> { y, height } | undefined (measured layout); lineHeight: px (Aa settings);
 *  - isContent(i): false for headings (never synced);
 * Cost: O(rows crossed since the hint), no allocation: fine on every scroll event.
 */
function syncRowIndex({ viewTop, start = 0, count, layoutOf, lineHeight, paddingBottom = ROW_PADDING_Y, epsilon = SYNC_CLIP_EPSILON_PX, isContent = () => true }) {
  if (!count) return -1;
  let i = Math.min(Math.max(0, start | 0), count - 1);
  // Back over rows that still reach into the viewport (the hint may be past the answer after scrolling up).
  while (i > 0) {
    const p = layoutOf(i - 1);
    if (!p || p.y + p.height <= viewTop) break;
    i--;
  }
  let firstMeasured = -1;
  for (; i < count; i++) {
    const l = layoutOf(i);
    if (!l) break;
    if (firstMeasured < 0) firstMeasured = i;
    if (isContent(i) && lastLineVisible(viewTop, l, lineHeight, paddingBottom, epsilon)) return i;
  }
  // Everything measured is clipped (the end of the window): the last measured content row, else the last measured row.
  for (let j = i - 1; j >= Math.max(0, firstMeasured); j--) if (isContent(j)) return j;
  return firstMeasured < 0 ? -1 : i - 1;
}

module.exports = { SYNC_CLIP_EPSILON_PX, ROW_PADDING_Y, textLineHeightPx, lastLineThreshold, lastLineVisible, syncRowIndex };
