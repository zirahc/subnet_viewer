/**
 * Geometry for rows that scroll sideways (navigation, tab lists): which side
 * has hidden items, and how far to scroll to reveal one. Pure (scroll.test.ts).
 */

export interface Span {
  left: number;
  right: number;
}

/**
 * Horizontal scroll change that brings `item` fully into `view` with `pad`
 * pixels to spare: negative scrolls left, 0 when it is already visible. An
 * item wider than the view is aligned at its start.
 */
export function revealDelta(item: Span, view: Span, pad = 0): number {
  const startGap = item.left - pad - view.left;
  if (startGap < 0) return startGap;
  const endGap = item.right + pad - view.right;
  if (endGap > 0) return Math.min(endGap, startGap);
  return 0;
}

/** Which sides of a horizontally scrolling box hide content (1px slack for subpixel widths). */
export function overflowEdges(scrollLeft: number, scrollWidth: number, clientWidth: number): { start: boolean; end: boolean } {
  const max = scrollWidth - clientWidth;
  if (max <= 1) return { start: false, end: false };
  return { start: scrollLeft > 1, end: scrollLeft < max - 1 };
}
