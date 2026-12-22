export interface Rect { x: number; y: number; width: number; height: number; }
export interface Point { x: number; y: number; }
export interface Size { width: number; height: number; }

/**
 * Clamp a position so the window stays fully inside the workArea.
 * Pure function — no electron deps — so it's unit-testable.
 */
export function clampToWorkArea(pos: Point, size: Size, workArea: Rect): Point {
  const maxX = workArea.x + workArea.width - size.width;
  const maxY = workArea.y + workArea.height - size.height;
  return {
    x: Math.max(workArea.x, Math.min(pos.x, maxX)),
    y: Math.max(workArea.y, Math.min(pos.y, maxY)),
  };
}

// Every buddy window's size lives here (main.ts imports them), so windows and positioning math can't drift apart.

// Visible action-bar row: four 28px buttons, 4 × 28 + 3 × 2 gaps + 2 × 4 padding + 2 × 1 border.
export const BAR_CONTENT: Size = { width: 128, height: 38 };
// The bar WINDOW is padded around the row: the press bounce needs room, and a tooltip cannot leave its window
// (the widest is ~140px and sits ~26px above the panel).
export const BAR_PADDING = 8;
export const BAR_PADDING_X = 20;
export const BAR_TOOLTIP_ROOM = 34;
export const BAR_SIZE: Size = {
  width: BAR_CONTENT.width + BAR_PADDING_X * 2,
  height: BAR_CONTENT.height + BAR_TOOLTIP_ROOM + BAR_PADDING,
};
export const BAR_GAP_PX = 6;

export const MASCOT_SIZE: Size = { width: 112, height: 112 };
export const CHAT_SIZE: Size = { width: 320, height: 480 };
/** The chat's larger size (the bar's size button). Layouts take the chat's CURRENT size; CHAT_SIZE is the default. */
export const CHAT_SIZE_LARGE: Size = { width: 440, height: 660 };

/**
 * The mascot ARTWORK's insets, as fractions of window height. The rig's viewBox "-3 -5 30 30" has ink only at
 * y=0..21 (headroom for raised-arm poses; feet end at 96 of 112px), so gaps are measured to the INK and the
 * per-side window gap is derived.
 */
const MASCOT_INK_TOP_INSET = 5 / 30;
const MASCOT_INK_BOTTOM_INSET = 4 / 30;

/** Gap between the chat panel and the mascot's ARTWORK (not his window edge). */
export const CHAT_GAP_PX = 4;

/**
 * The mascot's visible artwork rect. Vertical only: keeping the full width keeps the "chat never covers him"
 * check conservative.
 */
export function mascotInkRect(mascotBounds: Rect): Rect {
  const top = Math.round(mascotBounds.height * MASCOT_INK_TOP_INSET);
  const bottom = Math.round(mascotBounds.height * MASCOT_INK_BOTTOM_INSET);
  return {
    x: mascotBounds.x,
    y: mascotBounds.y + top,
    width: mascotBounds.width,
    height: mascotBounds.height - top - bottom,
  };
}

/** Chat's horizontal nudge off the group's true centre. */
const CHAT_NUDGE_X = 10;

/**
 * The VISIBLE button row: always to the mascot's right, bottom level with his feet (the window sits BAR_PADDING
 * outside it). No left/right flip: the bar only exists with the chat open, and wherever the chat fits (303px right
 * of the mascot) the bar (266px) does too.
 */
export function computeBarContentRect(mascotBounds: Rect): Rect {
  // The button strip's bottom matches the mascot's feet (not his hands).
  const ink = mascotInkRect(mascotBounds);
  return {
    x: mascotBounds.x + mascotBounds.width + BAR_GAP_PX,
    y: ink.y + ink.height - BAR_CONTENT.height,
    width: BAR_CONTENT.width,
    height: BAR_CONTENT.height,
  };
}

/**
 * The chat's left edge relative to the mascot's. Independent of the mascot's position: the pair are
 * horizontally RIGID.
 */
export function chatOffsetX(mascotBounds: Rect, chat: Size = CHAT_SIZE): number {
  const bar = computeBarContentRect(mascotBounds);
  const groupLeft = Math.min(mascotBounds.x, bar.x);
  const groupRight = Math.max(mascotBounds.x + mascotBounds.width, bar.x + bar.width);
  const chatX = Math.round((groupLeft + groupRight) / 2) - Math.round(chat.width / 2) + CHAT_NUDGE_X;
  return chatX - mascotBounds.x;
}

/**
 * The mascot-x range that keeps the CHAT fully on screen: the pair are rigid, so he stops rather than sliding
 * out from under it. Vertical is not constrained this way (it would leave a sliver to drag in);
 * computeGroupLayout handles it at drag-release.
 */
export function mascotXRangeForChat(mascotBounds: Rect, workArea: Rect, chat: Size = CHAT_SIZE): { min: number; max: number } {
  const dx = chatOffsetX(mascotBounds, chat);
  const min = workArea.x - dx;
  const max = workArea.x + workArea.width - chat.width - dx;
  // max < min only if the workArea is narrower than the chat — pin to min.
  return { min, max: Math.max(min, max) };
}

/** Bar WINDOW position (the content rect grown by its padding and the tooltip room above), clamped. */
export function computeBarPosition(mascotBounds: Rect, workArea: Rect): Point {
  const c = computeBarContentRect(mascotBounds);
  return clampToWorkArea({ x: c.x - BAR_PADDING_X, y: c.y - BAR_TOOLTIP_ROOM }, BAR_SIZE, workArea);
}

export interface GroupLayout {
  /** Where the mascot should sit — usually unchanged, but see the squash tier. */
  mascot: Point;
  /** Where the chat should sit relative to that mascot position. */
  chat: Point;
}

/**
 * Lay out mascot + chat. The pair are RIGID: whenever the chat would leave the screen the MASCOT gives way.
 * Horizontally he is pinned to mascotXRangeForChat. Vertically:
 *   1. Chat BELOW the mascot+bar group, centred on its visible span.
 *   2. Chat ABOVE when it won't fit below (above/below is the only flip).
 *   3. SQUASHED, when neither fits (common on ~850px-tall screens): pin the chat on screen away from the nearer
 *      edge and move the MASCOT to CHAT_GAP_PX from it, so the chat never covers him.
 * The tier-3 result is a FIXED POINT, so callers can apply it without oscillating.
 */
export function computeGroupLayout(mascotBounds: Rect, workArea: Rect, chat: Size = CHAT_SIZE): GroupLayout {
  // Pin the MASCOT so the chat lands on screen with the rigid offset intact.
  const dx = chatOffsetX(mascotBounds, chat);
  const range = mascotXRangeForChat(mascotBounds, workArea, chat);
  const mascotX = Math.round(Math.max(range.min, Math.min(mascotBounds.x, range.max)));
  const x = mascotX + dx;
  const mascot: Point = { x: mascotX, y: mascotBounds.y };

  // Per-side window gaps so the gap to his ARTWORK is CHAT_GAP_PX both ways. gapAbove goes NEGATIVE (his
  // transparent headroom overlaps the chat): safe because the mascot renders above the chat and BuddyChat has
  // 12px of bottom padding there.
  const gapBelow = CHAT_GAP_PX - Math.round(mascotBounds.height * MASCOT_INK_BOTTOM_INSET);
  const gapAbove = CHAT_GAP_PX - Math.round(mascotBounds.height * MASCOT_INK_TOP_INSET);

  const belowY = mascotBounds.y + mascotBounds.height + gapBelow;
  if (belowY + chat.height <= workArea.y + workArea.height) {
    return { mascot, chat: { x, y: belowY } };
  }
  const aboveY = mascotBounds.y - chat.height - gapAbove;
  if (aboveY >= workArea.y) {
    return { mascot, chat: { x, y: aboveY } };
  }

  // Tier 3: bounce away from the nearer edge (also the shortest mascot move).
  const roomAbove = mascotBounds.y - workArea.y;
  const roomBelow = workArea.y + workArea.height - (mascotBounds.y + mascotBounds.height);
  const chatGoesAbove = roomAbove >= roomBelow;
  const chatY = chatGoesAbove ? workArea.y : workArea.y + workArea.height - chat.height;
  const mascotY = chatGoesAbove
    ? chatY + chat.height + gapAbove
    : chatY - gapBelow - mascotBounds.height;
  const mascotSize: Size = { width: mascotBounds.width, height: mascotBounds.height };
  return {
    mascot: clampToWorkArea({ x: mascotX, y: mascotY }, mascotSize, workArea),
    chat: { x, y: chatY },
  };
}

/** Breathing room between the taskbar-style chat and the screen edge. */
const TRAY_EDGE_GAP_PX = 8;

/**
 * The chat and button row when the buddy is a TASKBAR ICON instead of a floating mascot (computeGroupLayout would
 * leave a hole where the mascot goes). The chat sits against the bar holding the icon, centred on it, with the
 * buttons directly under it; the bar window starts at the chat's bottom and draws its row at its own top
 * (buddy:bar-state `under`). `icon` is null where the OS won't say (Linux): bottom-right corner. An icon in the
 * top half puts the chat at the top.
 */
export function computeTrayLayout(icon: Rect | null, workArea: Rect, chatSize: Size = CHAT_SIZE): { chat: Point; bar: Point } {
  const groupHeight = chatSize.height + BAR_SIZE.height;
  const atTop = !!icon && icon.y + icon.height / 2 < workArea.y + workArea.height / 2;
  const centreX = icon
    ? icon.x + icon.width / 2
    : workArea.x + workArea.width - TRAY_EDGE_GAP_PX - chatSize.width / 2;
  const chatY = atTop
    ? workArea.y + TRAY_EDGE_GAP_PX
    : workArea.y + workArea.height - TRAY_EDGE_GAP_PX - groupHeight;
  const chat = clampToWorkArea(
    { x: Math.round(centreX - chatSize.width / 2), y: Math.round(chatY) },
    chatSize,
    workArea,
  );
  const bar = clampToWorkArea(
    { x: chat.x + Math.round((chatSize.width - BAR_SIZE.width) / 2), y: chat.y + chatSize.height },
    BAR_SIZE,
    workArea,
  );
  return { chat, bar };
}
