import type { WebglAddon } from '@xterm/addon-webgl';

/**
 * The terminals' WebGL layers, kept within the browser's limit: a page gets 16 live
 * contexts and the oldest is silently killed. Under the limit every terminal keeps
 * its layer. When full, showing one takes the layer of the hidden terminal shown
 * least recently (rebuilding costs 30-50 ms, so release only when forced). A
 * visible terminal's layer is never taken. Module state is per window.
 */
export const WEBGL_LAYER_LIMIT = 16;

export interface WebglHolder {
  /** Is this terminal on screen now? A visible holder's layer is never taken. */
  isVisible(): boolean;
  /** Give the layer back (the pool calls this to make room; it must call releaseWebglSlot). */
  evict(): void;
}

// Chromium desktop's limit. Android's WebView may allow fewer (unverified).
const holders = new Set<WebglHolder>();
// Kept even while a terminal holds no layer; one never shown ranks oldest.
const lastShown = new WeakMap<WebglHolder, number>();
let clock = 0;

/** Room for one more layer without taking one? (a terminal mounted hidden builds only then) */
export function webglSlotFree(): boolean {
  return holders.size < WEBGL_LAYER_LIMIT;
}

/** Take back the layer of the hidden holder shown least recently; false when every holder is on screen. */
function evictOldestHidden(): boolean {
  let oldest: WebglHolder | null = null;
  let oldestAt = Infinity;
  for (const h of holders) {
    const at = lastShown.get(h) ?? 0;
    if (!h.isVisible() && at < oldestAt) { oldest = h; oldestAt = at; }
  }
  if (!oldest) return false;
  oldest.evict();
  holders.delete(oldest);   // evict() releases its slot; this only guarantees the loops below end
  return true;
}

/** Take a slot for `holder`, first taking back the least recently shown hidden layer(s) if the pool is full. */
export function claimWebglSlot(holder: WebglHolder): void {
  if (holders.has(holder)) return;
  // A terminal mounted on screen claims before it is noted as shown, so rank it newest here.
  if (holder.isVisible()) lastShown.set(holder, ++clock);
  while (holders.size >= WEBGL_LAYER_LIMIT && evictOldestHidden()) { /* make room */ }
  holders.add(holder);
}

/** The terminal was just shown: it is now the most recently used. */
export function noteWebglShown(holder: WebglHolder): void {
  lastShown.set(holder, ++clock);
}

/**
 * A terminal was just hidden: give back layers above the limit (only possible when
 * more than 16 were on screen at once).
 */
export function trimWebglPool(): void {
  while (holders.size > WEBGL_LAYER_LIMIT && evictOldestHidden()) { /* back to the limit */ }
}

/** The holder no longer has a layer (released, lost, or the terminal closed). */
export function releaseWebglSlot(holder: WebglHolder): void {
  holders.delete(holder);
}

/**
 * The cell a WebGL layer measures, remembered for terminals without a layer. WebGL
 * rounds cell width to device pixels and DOM drawing does not, so a hidden
 * terminal sized by the DOM cell would resize its program twice and Claude Code
 * would print its screen twice. `key` is character measure + pixel ratio.
 */
let webglCell: { key: string; width: number; height: number } | null = null;
let webglWorks = false;

/** A WebGL layer was built in this window (so a terminal without one will get one when shown). */
export function noteWebglWorks(): void {
  webglWorks = true;
}
/** Has any WebGL layer been built in this window? If never, every terminal draws (and measures) with DOM. */
export function webglWorksHere(): boolean {
  return webglWorks;
}
/** Remember the cell a terminal WITH a layer measures, for the character measure + zoom `key`. */
export function rememberWebglCell(key: string, cell: { width: number; height: number }): void {
  if (webglCell?.key === key && webglCell.width === cell.width && webglCell.height === cell.height) return;
  webglCell = { key, width: cell.width, height: cell.height };
}
/** The cell a WebGL layer measured for `key`; undefined when none has been measured at this font and zoom. */
export function webglCellFor(key: string): { width: number; height: number } | undefined {
  return webglCell?.key === key ? { width: webglCell.width, height: webglCell.height } : undefined;
}

/** How many layers the pool counts — rig/test instrument. */
export function webglLayerCount(): number {
  return holders.size;
}

/**
 * Dispose a WebGL layer AND hand its context back now: dispose() alone leaves it
 * counted until garbage collection. Lose it AFTER dispose, so TerminalView's
 * context-loss recovery never sees it. Uses the private `_renderer._gl`;
 * tests/terminal-webgl.test.ts fails if a package bump renames it.
 */
export function releaseWebgl(addon: WebglAddon): void {
  const gl = webglContextOf(addon);
  try { addon.dispose(); } catch { /* already disposed or never activated */ }
  loseWebglContext(gl);
}

/** The layer's graphics context, read BEFORE the layer is disposed (see releaseWebgl for the private member). */
export function webglContextOf(addon: WebglAddon): WebGL2RenderingContext | null {
  return (addon as unknown as { _renderer?: { _gl?: WebGL2RenderingContext | null } })._renderer?._gl ?? null;
}

/** Hand a context back to the browser now (call after its layer is disposed, so no loss handler sees it). */
export function loseWebglContext(gl: WebGL2RenderingContext | null): void {
  try { gl?.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* context already gone */ }
}
