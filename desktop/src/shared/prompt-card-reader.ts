// From what a terminal screen shows, decides when a prompt card goes up and comes down. One per session.
//
// The computer's main process (main/session-screens.ts) and the Android app's renderer both use it, so they decide the
// same way; each caller supplies how to read the screen, what is waiting, and where a card goes. A known setup prompt
// (or, while starting, any Claude Code dialog) becomes a card after a debounce unless a permission ask owns the menu.
import { parseInkSelect, menuToButtons, HELD_MESSAGE_TITLE, type ParsedMenu } from './ink-select-parser';
import { cardTitleFor, cardDescriptionFor, PROMPT_DEBOUNCE_MS, GENERIC_CARD_DEBOUNCE_MS, POST_PERMISSION_COOLDOWN_MS, DISMISS_DEBOUNCE_MS, REISSUE_MS } from './prompt-card-rules';
import { readInputFocus } from './cc-input-focus';
import type { PromptCardButton } from './session-live-types';

const MAX_RECHECKS = 5;

interface CardToShow {
  promptId: string;
  title: string;
  description?: string;
  buttons: PromptCardButton[];
  defaultIndex?: number;
}

export interface PromptCardReaderDeps {
  /** The visible screen as text (shared/terminal-screen-text.ts), or null / '' when there is no terminal to read. */
  readScreen(): string | null | undefined;
  /** What the session is waiting on, or null when unknown (nothing shown or dismissed). `permissionCard`: a
   *  permission, question or plan card is up, live OR KEPT (`asking` is live only): no generic card beside one. */
  need(): { asking: boolean; started: boolean; permissionCard: boolean } | null;
  /** When the last live permission ask closed (ms), or 0: the menu may still be redrawing, so it is not read as a new one. */
  askClearedAt(): number;
  /** Was the card with this id answered (by the person, on any screen)? Only asked for a navigated card. */
  isAnswered(promptId: string): boolean;
  show(card: CardToShow): void;
  dismiss(promptId: string): void;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Your title for a Claude Code session code, for the held-message card (main/peer-sessions.ts). Absent: codes stay. */
  peerTitle?(code: string): string | undefined;
  /** Refresh what peerTitle answers; called when a held-message dialog is first seen, so the debounce covers the read. */
  warmPeerTitles?(): void;
}

export class PromptCardReader {
  private lastMenuId: string | null = null;
  private shownMenuId: string | null = null;
  private shownPromptId: string | null = null;
  private shownHasPick = false;
  private pendingShow: unknown | null = null;
  private dismissTimer: unknown | null = null;
  private reissueTimer: unknown | null = null;
  private recheckTimer: unknown | null = null;
  private rechecks = 0;
  /** The GENERIC card on show, withdrawn if a hook ask arrives after it. */
  private genericShownId: string | null = null;

  constructor(private readonly deps: PromptCardReaderDeps) {}

  /** A menu is on screen, or a card/timer of this reader is still waiting to be settled: the terminal is still worth reading. */
  get busy(): boolean { return this.lastMenuId !== null || this.pendingShow !== null || this.dismissTimer !== null; }

  /** A card is up (main: is an Enter an answer to a navigated card?). */
  get shownNavigatedCard(): boolean { return this.shownPromptId !== null && this.shownHasPick; }
  get shownCardId(): string | null { return this.shownPromptId; }

  /** The screen changed (or a timer's worth of time passed): decide. Returns whether anything here still needs the screen. */
  scan(): void {
    const need = this.deps.need();
    if (!need) return;
    // A live ask silences the reader: the permission card owns that menu (a kept ask, whose hook closed, does not).
    if (need.asking) {
      // A hook ask arrived after a generic card went up for the same menu: withdraw it, or two cards type into one
      // question. The menu stays "shown", so it gets no card again.
      if (this.genericShownId !== null) { const id = this.genericShownId; this.genericShownId = null; this.deps.dismiss(id); }
      return;
    }
    // The permission just closed and Claude Code may still be redrawing its menu: do not read it as a new one.
    const cleared = this.deps.askClearedAt();
    if (cleared && this.deps.now() - cleared < POST_PERMISSION_COOLDOWN_MS) return;
    const screen = this.deps.readScreen();
    if (!screen) return;

    const menu = parseInkSelect(screen);
    const lastMenuId = this.lastMenuId;
    const starting = !need.started;

    if (menu) {
      this.clear('dismissTimer');
      if (menu.id !== lastMenuId) {
        // A DIFFERENT menu replaced the previous one: retire the old card BEFORE the known-title gate can bail out, or it
        // stays open and blocks sends. Gated on a card actually shown, so false-positive "menus" cost nothing.
        this.clear('pendingShow');
        if (lastMenuId && this.shownMenuId === lastMenuId) {
          this.shownMenuId = null;
          const id = this.shownPromptId ?? lastMenuId;
          this.shownPromptId = null;
          this.genericShownId = null;
          this.deps.dismiss(id);
        }
        this.clear('reissueTimer');
        this.rechecks = 0;
        this.lastMenuId = menu.id;
        // Permission prompts and numbered lists are skipped (hooks handle permissions).
        const card = cardTitleFor(menu, starting, screen);
        if (card === null) return;
        // A KEPT permission card (hook closed) does not silence this reader, so check it here.
        if (card.generic && need.permissionCard) return;
        this.scheduleShow(menu, card.title, menu.id, card.generic);
      } else {
        // A readable menu with no card showing or scheduled gets one now (an unreadable frame may have cancelled the timer).
        const card = cardTitleFor(menu, starting, screen);
        const blockedByCard = card !== null && card.generic && need.permissionCard;
        if (card !== null && !blockedByCard && this.shownMenuId !== menu.id && this.pendingShow === null) this.scheduleShow(menu, card.title, menu.id, card.generic);
        // Its card was ANSWERED and an identical dialog is (still) there: Claude Code asked the same question again.
        if (card !== null && !blockedByCard && this.shownMenuId === menu.id) this.checkReissue(menu, card.title, card.generic);
      }
    } else if (lastMenuId && this.dismissTimer === null) {
      // The menu is gone: debounce the dismissal so a brief redraw (clear -> redraw) does not reset duplicate detection.
      this.clear('pendingShow');
      this.dismissTimer = this.deps.setTimer(() => {
        this.dismissTimer = null;
        const shownId = this.shownPromptId ?? lastMenuId;
        if (this.shownMenuId === lastMenuId) this.shownMenuId = null;
        this.shownPromptId = null;
        this.genericShownId = null;
        this.lastMenuId = null;
        this.deps.dismiss(shownId);
      }, DISMISS_DEBOUNCE_MS);
    }
  }

  private clear(which: 'pendingShow' | 'dismissTimer' | 'reissueTimer' | 'recheckTimer'): void {
    const h = this[which];
    if (h !== null) { this.deps.clearTimer(h); this[which] = null; }
  }

  private scheduleShow(menu: ParsedMenu, title: string, promptId: string = menu.id, generic = false): void {
    if (title === HELD_MESSAGE_TITLE) this.deps.warmPeerTitles?.();
    // Debounce so the hook system can deliver a PermissionRequest first. A generic card waits longer.
    this.pendingShow = this.deps.setTimer(() => {
      this.pendingShow = null;
      const need = this.deps.need();
      if (!need || need.asking) return;
      const cleared = this.deps.askClearedAt();
      if (cleared && this.deps.now() - cleared < POST_PERMISSION_COOLDOWN_MS) return;
      // The menu must STILL be on screen: a card for a vanished menu is stranded on an idle terminal.
      const nowScreen = this.deps.readScreen();
      const nowMenu = nowScreen ? parseInkSelect(nowScreen) : null;
      if (!nowMenu || nowMenu.id !== menu.id) { this.recheckSoon(); return; }
      // Re-check what made it generic: no permission card claimed it, and the dialog still holds the keyboard.
      if (generic && (need.permissionCard || readInputFocus(nowScreen ?? '').kind !== 'popup')) { this.recheckSoon(); return; }
      const buttons = menuToButtons(menu);
      const verified = buttons.some((b) => b.pick);
      this.shownMenuId = menu.id;
      this.shownPromptId = promptId;
      this.shownHasPick = verified;
      this.genericShownId = generic ? promptId : null;
      this.deps.show({
        promptId, title,
        // The held-message dialog's raw text is rewritten into who sent it and what it says (prompt-card-rules).
        ...(cardDescriptionFor(menu, title, this.deps.peerTitle) !== undefined ? { description: cardDescriptionFor(menu, title, this.deps.peerTitle) } : {}),
        buttons: buttons.map((b) => ({
          label: b.label, input: b.input,
          ...(b.submitInput !== undefined ? { submitInput: b.submitInput } : {}),
          ...(b.pick ? { pick: b.pick } : {}),
        })),
        // An unnumbered dialog is answered by moving Claude Code's cursor, so start where it is.
        ...(verified ? { defaultIndex: nowMenu.selectedIndex } : {}),
      });
    }, generic ? GENERIC_CARD_DEBOUNCE_MS : PROMPT_DEBOUNCE_MS);
  }

  /**
   * The card was due while the menu was half redrawn. A question that then stands still draws nothing more, so no output
   * would ever bring it back: look again, a few times per menu.
   */
  private recheckSoon(): void {
    if (this.recheckTimer !== null || this.rechecks >= MAX_RECHECKS) return;
    this.rechecks++;
    this.recheckTimer = this.deps.setTimer(() => { this.recheckTimer = null; this.scan(); }, DISMISS_DEBOUNCE_MS);
  }

  /**
   * An answered card whose identical dialog is still up REISSUE_MS later gets a fresh one (`<menu id>~1`). Only
   * answered, navigated cards (a digit answer completes before anything is known), once per dialog, re-checked on fire.
   */
  private checkReissue(menu: ParsedMenu, title: string, generic: boolean): void {
    if (this.reissueTimer !== null) return;
    const promptId = this.shownPromptId ?? menu.id;
    if (promptId === `${menu.id}~1`) return;
    if (!this.shownHasPick || !this.deps.isAnswered(promptId)) return;
    this.reissueTimer = this.deps.setTimer(() => {
      this.reissueTimer = null;
      const nowScreen = this.deps.readScreen();
      const nowMenu = nowScreen ? parseInkSelect(nowScreen) : null;
      if (!nowMenu || nowMenu.id !== menu.id) return;
      if (!this.deps.isAnswered(promptId)) return;
      // The answered card leaves (a window's reducer keeps it as the record of the first answer).
      this.deps.dismiss(promptId);
      this.scheduleShow(nowMenu, title, `${menu.id}~1`, generic);
    }, REISSUE_MS);
  }

  /** Stop everything this reader has scheduled and forget its state (the terminal is gone). */
  dispose(): void {
    this.clear('pendingShow'); this.clear('dismissTimer'); this.clear('reissueTimer'); this.clear('recheckTimer');
    this.lastMenuId = null; this.rechecks = 0; this.shownMenuId = null; this.shownPromptId = null; this.shownHasPick = false; this.genericShownId = null;
  }
}
