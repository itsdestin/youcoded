import { getCapabilities } from '../../platform';
import { composeInsert } from './compose-insert';
import { openFile } from '../../utils/open-file';
import { LONG_PASTE_CHARS } from '../../../shared/pasted-text';
import { PASTE_TEXT_EVENT } from '../composer/use-long-paste';
import { readAloud } from '../read-aloud/instance';
import { speakableFromElement } from '../read-aloud/speakable';
import { getSheetSelectionText } from '../artifact-views/artifact-find-bridge';
import { copyText, readText, canCopyImageHere, copyImageFromPage } from './clipboard';
import { canCopyMadePicture, canOpenMedia, canRevealMedia, canSaveMadeCopy, copyMadePicture, openMedia, revealMedia, saveMadePicture } from '../media/media-actions';
import { announce } from '../../utils/announce';
import { chipPathOf, selectionTextWithChipPaths, FORMULA_SELECTOR } from './chip-copy';
import { editorViewFor } from '../artifact-views/cm/editor-registry';
import type { MenuIconName } from './menu-icons';

import { addComment as addDocComment } from '../../state/doc-comments-store';
import { isWatchedChat } from '../../state/watch-state';
import { genRefId, truncateQuote, type ComposeRef } from './compose-ref';
// The same occurrence counting `resolveSelector` re-finds a quote with.
import { quoteContextAt } from '../../../shared/doc-comments-anchor';
// Must skip the same nodes as use-quote-marks.ts, or a saved quote won't re-anchor.
import { isAnchorSkipped } from '../comments/anchor-skip';
import { chatCopyFolder, watchedCopyPath, revealFromChat, revealFromElement } from '../../utils/chat-shell';

// The right-click menu for a DOM target and the current selection. The host owns position and
// rendering. Returns null when there is nothing to offer, leaving the event alone.

export type MenuEntry =
  | {
      type: 'item';
      id: string;
      label: string;
      icon: MenuIconName;
      kbd?: string;
      primary?: boolean;
      disabled?: boolean;
      /** The row a list opens at (a web page's drop-down). */
      current?: boolean;
      run: () => void | Promise<void>;
    }
  | { type: 'sep' };

const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
const mod = (key: string) => (isMac ? `⌘${key}` : `Ctrl+${key}`);
// Loosely typed: window.claude is preload on desktop, remote-shim elsewhere.
const shell = () => (window as { claude?: { shell?: any } }).claude?.shell;

function selectionText(): string {
  return window.getSelection()?.toString() ?? '';
}

// Copy gives a file chip its full path, like Ctrl+C. Comments and "Ask about this" match their
// quote against on-screen words, so they use selectionText. A typeset formula has no words on
// screen (its glyphs read as gibberish), so "Ask about this" quotes it as written.
function selectionQuoteText(): string {
  return selectionTextWithChipPaths(window.getSelection(), FORMULA_SELECTOR) ?? selectionText();
}

function selectionCopyText(): string {
  const sel = window.getSelection();
  return selectionTextWithChipPaths(sel) ?? sel?.toString() ?? '';
}

// App chrome (<button>, `select-none`) is not highlightable, so never copy material; CSS can't
// keep it out of `textContent`. `select-text` opts back in (a file name that is a button).
const CHROME = 'button, .select-none';

export function isChrome(el: Element): boolean {
  const chrome = el.closest(CHROME);
  if (!chrome) return false;
  const optIn = el.closest('.select-text');
  return !(optIn && chrome.contains(optIn));
}

// An element's text minus chrome, for the no-selection fallback. `chipPaths`: file chips as
// their full path (Copy) rather than the on-screen name (quotes).
function readableText(root: Element, chipPaths = false): string {
  let text = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let lastChip: Element | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const found = chipPathOf(node);
    // A formula is always its source; a file chip only when copying.
    const chip = found && (chipPaths || found.chip.matches(FORMULA_SELECTOR)) ? found : null;
    if (chip) {
      if (chip.chip !== lastChip) text += chip.path;
      lastChip = chip.chip;
      continue;
    }
    if (node.parentElement && !isChrome(node.parentElement)) text += node.textContent ?? '';
  }
  return text;
}

/** The chat timeline entry (ChatView's data-entry-key) a target sits in. */
function entryKeyOf(el: Element): string | undefined {
  return el.closest<HTMLElement>('[data-entry-key]')?.dataset.entryKey;
}

function closestBubble(el: Element): Element | null {
  return el.closest('.assistant-bubble, .user-bubble');
}

// A previewed past conversation (SessionPreviewPane) stamps data-conversation-id/-title, used
// to name it in "Ask about this". Absent in the live chat.
function closestPreviewConversation(el: Element): { id: string; title: string } | null {
  const container = el.closest('[data-conversation-id]');
  if (!(container instanceof HTMLElement)) return null;
  const id = container.getAttribute('data-conversation-id');
  if (!id) return null;
  return { id, title: container.getAttribute('data-conversation-title') || '' };
}

function baseName(p: string): string {
  return p.replace(/\\/g, '/').split('/').pop() || p;
}

function selectElementContents(el: Element): void {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
}

// "Ask about this" puts a reference pill in the composer's sentence (InputBar handles it).
function addReference(ref: ComposeRef, from: Element): void {
  composeInsert({ ref }, from);
}

/** "line N" / "lines N-M" from describeArtifactSelection's own strings, or
 *  null when it fell back to a quote (no reliable source mapping). */
function parseLineRef(ref: string): { startLine: number; endLine: number } | null {
  const single = /^line (\d+)$/.exec(ref);
  if (single) return { startLine: +single[1], endLine: +single[1] };
  const range = /^lines (\d+)-(\d+)$/.exec(ref);
  if (range) return { startLine: +range[1], endLine: +range[2] };
  return null;
}

/** Margin-card label: "line 12-18 · file.ts", else just the file name. */
function sourceLabelFor(ref: string, path: string): string {
  const line = parseLineRef(ref);
  return line ? `${ref} · ${baseName(path)}` : baseName(path);
}

/** The "Ask about this" pill for a file selection: "line 12-18 · file.ts", else the quote. */
function buildDocRef(quote: string, ref: string, path: string): ComposeRef {
  const line = parseLineRef(ref);
  const fileName = baseName(path);
  return {
    id: genRefId(),
    kind: 'doc',
    path,
    fileName,
    quote: quote.slice(0, 2000),
    label: line ? `${ref} · ${fileName}` : `“${truncateQuote(quote)}”`,
    lineRange: line ? [line.startLine, line.endLine] : undefined,
  };
}


// Copy + Select all — shared tail for every read-only chat menu.
function textBasics(bubble: Element | null): MenuEntry[] {
  const sel = selectionCopyText();
  return [
    {
      type: 'item',
      id: 'copy',
      label: 'Copy',
      icon: 'copy',
      kbd: mod('C'),
      disabled: !sel && !bubble,
      // readableText, not textContent: leave chrome out.
      run: () => void copyText(sel || (bubble ? readableText(bubble, true) : '')),
    },
    {
      type: 'item',
      id: 'select-all',
      label: 'Select all',
      icon: 'select-all',
      kbd: mod('A'),
      disabled: !bubble,
      run: () => {
        if (bubble) selectElementContents(bubble);
      },
    },
  ];
}

// Input types that support setSelectionRange (email and number throw).
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'password']);

// Any other typing box (API keys, search, rename): Electron has no right-click menu of its own.
// Only in the computer's own window (nativeWindows): remote browsers and Android have native
// menus, and their clipboard read is often unavailable. The terminal keeps its own right-click.
function plainTextField(target: HTMLElement): HTMLInputElement | HTMLTextAreaElement | null {
  if (!getCapabilities().nativeWindows) return null;
  if (target.closest('.xterm')) return null;
  const el = target.closest('input, textarea');
  if (el instanceof HTMLTextAreaElement) return el.readOnly || el.disabled ? null : el;
  if (el instanceof HTMLInputElement) {
    if (el.readOnly || el.disabled) return null;
    return TEXT_INPUT_TYPES.has(el.getAttribute('type')?.toLowerCase() ?? '') ? el : null;
  }
  return null;
}

function editableMenu(el: HTMLTextAreaElement | HTMLInputElement, canAttachClipboardImage = false): MenuEntry[] {
  // Capture the selection now: focusing the menu blurs the box. `restore` puts it back.
  const selStart = el.selectionStart ?? 0;
  const selEnd = el.selectionEnd ?? 0;
  const hasSelection = selStart !== selEnd;
  const empty = (el.value ?? '').length === 0;
  const restore = () => {
    el.focus();
    el.setSelectionRange(selStart, selEnd);
  };
  // No Cut/Copy on a password box: it would put an unseen secret on the clipboard.
  const secret = el instanceof HTMLInputElement && el.type === 'password';
  const clipboardOut: MenuEntry[] = secret ? [] : [
    { type: 'item', id: 'cut', label: 'Cut', icon: 'cut', kbd: mod('X'), disabled: !hasSelection, run: () => { restore(); document.execCommand('cut'); } },
    { type: 'item', id: 'copy', label: 'Copy', icon: 'copy', kbd: mod('C'), disabled: !hasSelection, run: () => { restore(); document.execCommand('copy'); } },
  ];
  return [
    // execCommand fires 'input', so React's controlled value stays in sync.
    ...clipboardOut,
    { type: 'item', id: 'paste', label: 'Paste', icon: 'paste', kbd: mod('V'), run: async () => {
      restore();
      const t = await readText();
      if (t) {
        // The read is async; focus may have moved again.
        restore();
        // The message box turns a very long paste into a card (composer/use-long-paste.ts).
        const taken = canAttachClipboardImage && t.length > LONG_PASTE_CHARS
          && !el.dispatchEvent(new CustomEvent(PASTE_TEXT_EVENT, { detail: { text: t }, bubbles: true, cancelable: true }));
        if (!taken) document.execCommand('insertText', false, t);
      } else if (t === '' && canAttachClipboardImage) {
        // InputBar owns attachment state and the save route.
        el.dispatchEvent(new CustomEvent('youcoded:composer-paste-image', { bubbles: true }));
      }
    } },
    { type: 'sep' },
    { type: 'item', id: 'select-all', label: 'Select all', icon: 'select-all', kbd: mod('A'), disabled: empty, run: () => { el.focus(); el.select(); } },
  ];
}

// Cut/Copy/Paste for CodeMirror through the EditorView: execCommand bypasses its transactions.
function cmEditableMenu(contentEl: HTMLElement): MenuEntry[] {
  const view = editorViewFor(contentEl);
  if (!view) return [];
  const range = view.state.selection.main;
  const hasSelection = !range.empty;
  const selText = hasSelection ? view.state.sliceDoc(range.from, range.to) : '';
  const empty = view.state.doc.length === 0;
  return [
    { type: 'item', id: 'cut', label: 'Cut', icon: 'cut', kbd: mod('X'), disabled: !hasSelection, run: () => {
      void copyText(selText);
      view.dispatch({ changes: { from: range.from, to: range.to, insert: '' } });
      view.focus();
    } },
    { type: 'item', id: 'copy', label: 'Copy', icon: 'copy', kbd: mod('C'), disabled: !hasSelection, run: () => void copyText(selText) },
    { type: 'item', id: 'paste', label: 'Paste', icon: 'paste', kbd: mod('V'), run: async () => {
      const t = await readText();
      if (t) {
        view.dispatch({
          changes: { from: range.from, to: range.to, insert: t },
          selection: { anchor: range.from + t.length },
        });
      }
      view.focus();
    } },
    { type: 'sep' },
    { type: 'item', id: 'select-all', label: 'Select all', icon: 'select-all', kbd: mod('A'), disabled: empty, run: () => {
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      view.focus();
    } },
  ];
}

async function onCopyOf(sessionId: string, filePath: string, act: (here: string) => void): Promise<void> {
  const here = await watchedCopyPath(sessionId, filePath);
  if (here && here !== 'missing') act(here);
}

function filePillMenu(el: HTMLElement): MenuEntry[] {
  const abs = el.getAttribute('data-file-path') || '';
  const name = baseName(abs);
  const entries: MenuEntry[] = [];
  // WHY a chat another device runs is different: its path names a file on THAT device. With a synced copy of the project here, the same file of the copy is opened; without one, only Copy.
  const chat = el.closest('[data-chat-session-id]')?.getAttribute('data-chat-session-id');
  const watched = isWatchedChat(chat);
  if (getCapabilities().openInOs && (!watched || chatCopyFolder(chat!))) {
    const open = watched ? () => onCopyOf(chat!, abs, (here) => openFile(here, 'open the file', chat)) : () => openFile(abs, 'open the file', chat);
    const reveal = watched ? () => onCopyOf(chat!, abs, (here) => revealFromChat(chat!, here)) : () => revealFromElement(el, abs);
    entries.push(
      { type: 'item', id: 'open-file', label: 'Open file', icon: 'open', primary: true, run: open },
      { type: 'item', id: 'reveal', label: 'View in folder', icon: 'folder', run: reveal },
      { type: 'sep' },
    );
  }
  entries.push(
    { type: 'item', id: 'copy-name', label: 'Copy file name', icon: 'copy', run: () => void copyText(name) },
    { type: 'item', id: 'copy-path', label: 'Copy as path', icon: 'path', run: () => void copyText(abs) },
  );
  return entries;
}

// A picture in a chat. Failure messages claim no cause (error-message-standards.md): the
// picture may be gone, blocked or too big.
function imageMenu(img: HTMLImageElement, target: HTMLElement): MenuEntry[] {
  const src = img.currentSrc || img.src || '';
  const alt = (img.getAttribute('alt') || '').trim();
  const onWeb = /^https?:\/\//i.test(src);
  const desktop = getCapabilities().openInOs && typeof shell()?.pictureAction === 'function';
  const entries: MenuEntry[] = [];
  const attempt = async (action: 'copy' | 'save') => {
    let ok = false;
    if (desktop) {
      const r = await shell().pictureAction(action, src).catch(() => null);
      ok = !!r?.ok;
    } else if (action === 'copy') {
      ok = await copyImageFromPage(src);
    }
    if (!ok) announce(action === 'copy' ? "Couldn't copy that picture." : "Couldn't save that picture.");
  };
  // Only a web address or a MADE picture gets Copy and Save: the computer refuses other kinds
  // (picture-actions.ts). A made picture is found by media id, never a path, and its Open /
  // View in folder show only where main provides them.
  const madeId = img.getAttribute('data-media-id') || '';
  const madeSession = img.getAttribute('data-media-session') || '';
  if (madeId && madeSession) {
    const name = img.getAttribute('data-media-name') || 'picture.png';
    const done = (ok: boolean, what: string) => { if (!ok) announce(`Couldn't ${what} that picture.`); };
    if (canCopyMadePicture()) entries.push({ type: 'item', id: 'copy-image', label: 'Copy image', icon: 'copy', disabled: !src, run: async () => done(await copyMadePicture(src), 'copy') });
    // Open file's viewer can save it in the Android app, where a Save row would do nothing.
    if (canSaveMadeCopy()) entries.push({ type: 'item', id: 'save-image', label: 'Save image as\u2026', icon: 'save', disabled: !src, run: async () => done(await saveMadePicture(madeSession, madeId, src, name), 'save') });
    if (canOpenMedia()) entries.push({ type: 'item', id: 'open-file', label: 'Open file', icon: 'open', run: async () => done(await openMedia(madeSession, madeId), 'open') });
    // Computer only: a phone has no folder to open.
    if (getCapabilities().openInOs && canRevealMedia()) entries.push({ type: 'item', id: 'reveal', label: 'View in folder', icon: 'folder', run: async () => done(await revealMedia(madeSession, madeId), 'show') });
  }
  if (onWeb && (desktop || canCopyImageHere())) {
    entries.push({ type: 'item', id: 'copy-image', label: 'Copy image', icon: 'copy', disabled: !src, run: () => attempt('copy') });
  }
  if (onWeb && desktop) entries.push({ type: 'item', id: 'save-image', label: 'Save image as\u2026', icon: 'save', disabled: !src, run: () => attempt('save') });
  if (onWeb) entries.push({ type: 'item', id: 'copy-image-address', label: 'Copy image address', icon: 'link', run: () => void copyText(src) });
  if (entries.length) entries.push({ type: 'sep' });
  const name = alt || baseName(src.split(/[?#]/)[0]) || 'picture';
  const ref: ComposeRef = {
    id: genRefId(), kind: 'chat', label: `picture \u00b7 \u201c${truncateQuote(name, 24)}\u201d`,
    // What the assistant gets to find it again. A made picture uses its media id: its address
    // is a huge data: URL.
    quote: `Picture${alt ? `: ${alt}` : ''}${madeId ? ` (media id ${madeId})` : src ? ` (${src})` : ''}`.slice(0, 2000),
    entryKey: entryKeyOf(target),
  };
  entries.push({ type: 'item', id: 'ask', label: 'Ask about this', icon: 'ask', primary: true, run: () => addReference(ref, target) });
  return entries;
}

function linkMenu(a: HTMLAnchorElement, target: HTMLElement): MenuEntry[] {
  const href = a.href || a.getAttribute('href') || '';
  return [
    { type: 'item', id: 'open-link', label: 'Open link', icon: 'open', primary: true, disabled: !href, run: () => { if (href) shell()?.openExternal(href); } },
    { type: 'item', id: 'copy-link', label: 'Copy link address', icon: 'link', disabled: !href, run: () => void copyText(href) },
    { type: 'sep' },
    ...textBasics(closestBubble(target)),
  ];
}

function codeMenu(pre: HTMLElement, target: HTMLElement): MenuEntry[] {
  // textContent, not innerText: a streaming fence sits in chunk spans, and innerText adds a
  // blank line at each chunk edge.
  const code = (pre.textContent ?? '').replace(/\n+$/, '');
  const firstLine = code.split('\n', 1)[0] ?? '';
  // quote + entryKey let the chip light up this block again (chat-ref-highlight.ts).
  const ref: ComposeRef = {
    id: genRefId(), kind: 'chat', label: `code · “${truncateQuote(firstLine, 24)}”`,
    quote: code.slice(0, 2000), entryKey: entryKeyOf(target),
  };
  return [
    { type: 'item', id: 'ask', label: 'Ask about this', icon: 'ask', primary: true, disabled: !code, run: () => addReference(ref, target) },
    { type: 'item', id: 'copy-code', label: 'Copy code block', icon: 'code', disabled: !code, run: () => void copyText(code) },
    { type: 'sep' },
    ...textBasics(closestBubble(target)),
  ];
}

// Source line numbers for the selection, only where the DOM is a verbatim copy ('raw') or
// CodeMirror; rendered prose gets a quote. 'raw' uses first-occurrence indexOf, so a repeated
// selection can report the wrong line — acceptable for a label the user reviews.
// textContent, not innerText, which can count soft wraps as newlines.
function describeArtifactSelection(sel: string, container: HTMLElement): string {
  const source = container.getAttribute('data-artifact-source');
  // Never textContent for CM6: it virtualizes, so only viewport lines exist and the line number
  // would be wrong.
  if (source === 'cm6') {
    const view = editorViewFor(container);
    const range = view?.state.selection.main;
    if (view && range && !range.empty) {
      const startLine = view.state.doc.lineAt(range.from).number;
      const endLine = view.state.doc.lineAt(range.to).number;
      return startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
    }
    return `"${sel}"`;
  }
  const pre = source === 'raw' ? container.querySelector('pre') : null;
  const full = pre?.textContent ?? '';
  const idx = pre ? full.indexOf(sel) : -1;
  if (idx !== -1) {
    const startLine = (full.slice(0, idx).match(/\n/g) || []).length + 1;
    const endLine = startLine + (sel.match(/\n/g) || []).length;
    return startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
  }
  return `"${sel}"`;
}

/** A right-clicked spreadsheet cell with no text selected: ask or comment on the CELL, with
 *  its shown value as the quote. */
function cellEntries(td: HTMLElement, path: string, projectRoot: string | undefined): MenuEntry[] {
  const cell = td.getAttribute('data-cell') || '';
  const value = (td.textContent ?? '').trim();
  // Tab name only for a multi-sheet workbook (XlsxView stamps both on the grid).
  const grid = td.closest<HTMLElement>('[data-sheet]');
  const sheet = grid && Number(grid.dataset.sheetCount) > 1 ? grid.dataset.sheet : undefined;
  const label = `${sheet ? `${sheet} · ` : ''}${cell} · ${baseName(path)}`;
  return [
    {
      type: 'item', id: 'ask', label: 'Ask about this', icon: 'ask', primary: true,
      run: () => addReference({ id: genRefId(), kind: 'doc', path, fileName: baseName(path), label, cell, sheet, quote: value }, td),
    },
    {
      type: 'item', id: 'comment', label: 'Add comment', icon: 'comment',
      run: () => { addDocComment(path, value, label, { cell, sheet, projectRoot }); },
    },
  ];
}

/** `root`'s text, and the Range's [start,end) offsets into that SAME string (which leaves
 *  anchor-skipped nodes out). `null` if a boundary isn't a descendant text node. */
function rangeTextOffsets(root: Node, range: Range): { text: string; start: number; end: number } | null {
  let start = -1;
  let end = -1;
  let text = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (isAnchorSkipped(node)) continue;
    if (start === -1 && node === range.startContainer) start = text.length + range.startOffset;
    if (node === range.endContainer) end = text.length + range.endOffset;
    text += node.textContent ?? '';
  }
  return start === -1 || end === -1 ? null : { text, start, end };
}

/** The source text and the current selection's offsets in it, per `data-artifact-source`,
 *  for `quoteContextAt`; `null` when they can't be mapped. */
function selectionOffsets(container: HTMLElement): { fullText: string; start: number; end: number } | null {
  const source = container.getAttribute('data-artifact-source');
  if (source === 'cm6') {
    // CM6 virtualizes: only its document and selection are reliable.
    const view = editorViewFor(container);
    const range = view?.state.selection.main;
    if (!view || !range || range.empty) return null;
    return { fullText: view.state.doc.toString(), start: range.from, end: range.to };
  }
  // Map the live Range, never indexOf(sel): that would take a repeated phrase's FIRST copy's
  // context whichever copy was selected.
  const root = source === 'raw' ? container.querySelector('pre') : container;
  if (!root) return null;
  const selection = window.getSelection();
  const range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
  if (!range) return null;
  const offsets = rangeTextOffsets(root, range);
  if (!offsets) return null;
  return { fullText: offsets.text, start: offsets.start, end: offsets.end };
}

/** Prefix/suffix/occurrence for this quote at this position, or `undefined`. */
function quoteContextFor(container: HTMLElement, sel: string): { prefix: string; suffix: string; occurrence: number } | undefined {
  if (!sel) return undefined;
  const offsets = selectionOffsets(container);
  return offsets ? quoteContextAt(offsets.fullText, offsets.start, offsets.end) : undefined;
}

function artifactMenu(container: HTMLElement, target?: HTMLElement): MenuEntry[] {
  // The project-relative path.
  const path = container.getAttribute('data-doc-path') || '';
  // Which project's comments (stamped by CommentableDocument), or a comment lands in the
  // loose-file store.
  const projectRoot = container.getAttribute('data-project-root') || undefined;
  const sel = selectionText().trim();
  const entries: MenuEntry[] = [];
  const cell = !sel && path ? target?.closest<HTMLElement>('[data-cell]') : null;
  if (cell && container.contains(cell)) entries.push(...cellEntries(cell, path, projectRoot));
  if (sel && path) {
    const ref = describeArtifactSelection(sel, container);
    const sourceLabel = sourceLabelFor(ref, path);
    const lineOpts = parseLineRef(ref) ?? undefined;
    const asked = selectionQuoteText().trim();
    // A comment is re-found by the page's text with formulas left out (anchor-skip), so save that.
    const offsets = window.getSelection() && selectionTextWithChipPaths(window.getSelection(), FORMULA_SELECTOR) !== null
      ? selectionOffsets(container) : null;
    const anchored = offsets?.fullText.slice(offsets.start, offsets.end).trim() || sel;
    const quoteCtx = quoteContextFor(container, anchored);
    entries.push({
      type: 'item',
      id: 'ask',
      label: 'Ask about this',
      icon: 'ask',
      primary: true,
      run: () => addReference(buildDocRef(asked, ref, path), container),
    });
    // "Add comment" opens an empty card to batch later; it sends nothing.
    entries.push({
      type: 'item',
      id: 'comment',
      label: 'Add comment',
      icon: 'comment',
      run: () => { addDocComment(path, anchored, sourceLabel, { ...lineOpts, ...quoteCtx, projectRoot }); },
    });
  }
  const basics = textBasics(container);
  // A spreadsheet's selection isn't page text (only visible cells are drawn): ask the viewer.
  const sheetText = !sel ? getSheetSelectionText() : null;
  if (sheetText !== null) basics[0] = { ...basics[0], run: () => void copyText(sheetText) } as MenuEntry;
  entries.push(...basics);
  return entries;
}

function textMenu(target: HTMLElement): MenuEntry[] {
  const bubble = closestBubble(target);
  // readableText: quote the message without tool card titles or other chrome.
  const quote = (selectionQuoteText().trim() || (bubble ? readableText(bubble).trim() : '')) ?? '';
  const entries: MenuEntry[] = [];
  if (quote) {
    // Name the past conversation in a preview.
    const previewRef = closestPreviewConversation(target);
    const label = previewRef
      ? `“${previewRef.title || 'Untitled thread'}” · “${truncateQuote(quote, 20)}”`
      : `“${truncateQuote(quote, 28)}”`;
    // quote + entryKey let the chip light up this message again (chat-ref-highlight.ts).
    const ref: ComposeRef = { id: genRefId(), kind: 'chat', label, quote: quote.slice(0, 2000), entryKey: entryKeyOf(target) };
    entries.push({ type: 'item', id: 'ask', label: 'Ask about this', icon: 'ask', primary: true, run: () => addReference(ref, target) });
  }
  // Read aloud; on the message already reading it becomes Stop reading.
  const readEl = target.closest<HTMLElement>('[data-read-key]');
  if (readEl) {
    const key = readEl.dataset.readKey!;
    entries.push(readAloud().readingKey() === key
      ? { type: 'item', id: 'read-aloud', label: 'Stop reading', icon: 'speak', run: () => { void readAloud().stop(); } }
      : { type: 'item', id: 'read-aloud', label: 'Read aloud', icon: 'speak', run: () => { void readAloud().start(key, speakableFromElement(readEl), readEl.dataset.readSession ?? null); } });
  }
  entries.push(...textBasics(bubble));
  return entries;
}

export function buildContextMenu(target: HTMLElement): MenuEntry[] | null {
  // Editable surfaces outside .chat-scroll (Electron has no default menu). [data-edit-menu]:
  // comment boxes, which may not carry a marker class.
  const editable = target.closest('.input-bar-textarea, .artifact-edit-textarea, [data-edit-menu]');
  if (editable instanceof HTMLTextAreaElement || editable instanceof HTMLInputElement) {
    return finalize(editableMenu(editable, editable.classList.contains('input-bar-textarea')));
  }
  // CodeMirror in edit mode. The contenteditable filter matters: read-only CM6 must fall
  // through to the artifact menu so "Ask about this" works.
  const cmEditable = target.closest('.cm-content[contenteditable="true"]');
  if (cmEditable instanceof HTMLElement) {
    return finalize(cmEditableMenu(cmEditable));
  }
  // Every other plain typing box, after the named surfaces so the composer keeps image paste.
  const field = plainTextField(target);
  if (field) return finalize(editableMenu(field));

  // The file viewer is outside .chat-scroll, so check it first. Chrome gets no menu (nothing
  // on it can be highlighted); the editable surfaces above are never chrome.
  const onChrome = isChrome(target);
  const artifactViewer = target.closest('[data-artifact-viewer]');
  if (artifactViewer instanceof HTMLElement) return onChrome ? null : finalize(artifactMenu(artifactViewer, target));

  // Otherwise chat content only: never the terminal or settings. A previewed conversation
  // deliberately lacks .chat-scroll (its CSS assumes the live composer), so
  // data-conversation-id is accepted too.
  if (!target.closest('.chat-scroll') && !target.closest('[data-conversation-id]')) return null;

  // Before the link check: a picture inside a link gets the picture's menu.
  const picture = target.closest('img');
  if (picture instanceof HTMLImageElement && !isChrome(picture) && (picture.currentSrc || picture.src)) {
    return finalize(imageMenu(picture, target));
  }
  const filePill = target.closest('[data-file-path]');
  if (filePill instanceof HTMLElement && filePill.getAttribute('data-file-path')) {
    return finalize(filePillMenu(filePill));
  }
  const link = target.closest('a[href]');
  if (link instanceof HTMLAnchorElement) return finalize(linkMenu(link, target));

  const pre = target.closest('pre');
  if (pre instanceof HTMLElement) return finalize(codeMenu(pre, target));

  // After the file, link and code checks: those keep their menus even on a button.
  if (onChrome) return null;
  return finalize(textMenu(target));
}

// Drop a menu with no actionable (enabled) item — e.g. a right-click on empty
// chat gutter — so the host doesn't pop an all-greyed shell.
function finalize(entries: MenuEntry[]): MenuEntry[] | null {
  return entries.some((e) => e.type === 'item' && !e.disabled) ? entries : null;
}
