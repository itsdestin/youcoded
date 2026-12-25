// How far a chat's messages slide (by transform) while the Android keyboard glides; must
// equal what the re-pin afterwards will scroll, or they jump. Not scrollHeight: it reports
// the visible height for a short conversation.

/** State as the glide began; `contentHeight` is the real content height, `lift` how far the
 *  keyboard has risen. */
export function keyboardContentLift(
  start: { contentHeight: number; visibleHeight: number; scrollTop: number },
  lift: number,
): number {
  // After the re-pin the scroller is `lift` shorter and at its bottom (0 if it no longer overflows).
  const pinnedTop = Math.max(0, start.contentHeight - (start.visibleHeight - lift));
  return pinnedTop - start.scrollTop;
}
