// mesh-prompt-answer.ts — the RUNNING device answers a card for a person on another device (Destin, watching deck W-13: full parity).
//
// WHY it exists: a question card, a plan menu and a "which one?" question are answered by keystrokes the window types into its own terminal after reading the screen.
// A device that only WATCHES a chat has no terminal, and raw typing is never for peers. So the watcher sends the PICK (which card, which button), and this device does exactly
// what its own window would do: the same drivers, the same screen checks, the same answer lock - against ITS OWN card, never against words the other device wrote.
//
// The bar: tied to the specific card (a stale or already-answered id is refused loudly, never applied to a later one); the first answer from any device wins; nothing typed unless
// the screen still shows what the card showed. Electron-free: everything it touches is injected, so tests run it against a fake screen.
import { answerInkMenu } from '../renderer/state/ink-menu-driver';
import { answerPlanMenu } from '../renderer/state/plan-menu-driver';
import type { PromptAnswerRequest, PromptAnswerResult, PromptRefusal } from '../shared/prompt-answer-types';
import { PROMPT_REFUSAL_COPY } from '../shared/prompt-answer-types';
import type { MenuAnswerLock } from './menu-answer-lock';

/** Gap between a menu's navigation write and its submit write (the same number the window waits: renderer/state/prompt-input.ts PROMPT_SUBMIT_DELAY_MS). */
const SUBMIT_DELAY_MS = 150;
/** Most card ids remembered as answered (a settled card stays settled long after anyone could answer it). */
const ANSWERED_MAX = 500;
/** How long the one-at-a-time lock stays held after a digit, so a second answer arriving at once is told "busy" (or finds the card gone). */
const HOLD_AFTER_DIGIT_MS = 400;

export interface PromptAnswerDeps {
  /** The visible screen of this session's terminal, or null. */
  read(sessionId: string): string | null;
  write(sessionId: string, data: string): boolean;
  settle(sessionId: string, ms: number): Promise<void>;
  now(): number;
  lock: Pick<MenuAnswerLock, 'acquire' | 'release'>;
  /** The open card on THIS device, with its buttons; null when it is gone. */
  promptOf(sessionId: string, promptId: string): { instance?: string; buttons: Array<{ label: string; input: string; submitInput?: string; pick?: { signature: string; index: number } }> } | null;
  /** The open ask (its recorded event) with this request id, or null when it is gone. */
  askEventOf(sessionId: string, requestId: string): unknown | null;
  /** Answer an ask the way a window's own button does (the same code as `permission:respond`). */
  respond(requestId: string, decision: object): boolean | Promise<boolean>;
  after?(fn: () => void, ms: number): void;
}

const refuse = (reason: PromptRefusal): PromptAnswerResult => ({ status: 'refused', reason, message: PROMPT_REFUSAL_COPY[reason] });

export class PromptAnswerer {
  /** Card / ask ids being answered or answered, by session: the FIRST answer wins, a second is told so. */
  readonly #claimed = new Map<string, Set<string>>();
  readonly #deps: PromptAnswerDeps;
  constructor(deps: PromptAnswerDeps) { this.#deps = deps; }

  #claim(sessionId: string, id: string): boolean {
    let set = this.#claimed.get(sessionId);
    if (!set) this.#claimed.set(sessionId, (set = new Set()));
    if (set.has(id)) return false;
    set.add(id);
    if (set.size > ANSWERED_MAX) set.delete(set.values().next().value as string);
    return true;
  }
  /** An answer that typed nothing leaves the card answerable (the person can try again); one that typed something keeps it claimed. */
  #unclaim(sessionId: string, id: string): void { this.#claimed.get(sessionId)?.delete(id); }
  forget(sessionId: string): void { this.#claimed.delete(sessionId); }

  async answer(sessionId: string, deviceId: string, req: PromptAnswerRequest): Promise<PromptAnswerResult> {
    const d = this.#deps;
    // 1. the card must still be open HERE. A stale id is the loud "already answered", never applied to whatever question is open now.
    const open = req.kind === 'card' ? d.promptOf(sessionId, req.promptId) : d.askEventOf(sessionId, req.requestId);
    if (!open) return refuse('already-answered');
    // A card's id is made from its options' words, so a LATER card can share it. What names THIS showing is the instance token the running device minted when it appeared: an answer must carry exactly it,
    // and the claim is kept per instance (a new showing starts unclaimed; a settled one is forgotten with its instance).
    if (req.kind === 'card' && (!(open as { instance?: string }).instance || (open as { instance?: string }).instance !== req.instance)) return refuse('already-answered');
    const id = req.kind === 'card' ? `${req.promptId}#${req.instance}` : req.requestId;
    // 2. first answer wins, across every device (and this device's own window, which settles the card by the same events)
    if (!this.#claim(sessionId, id)) return refuse('already-answered');
    let typed = false;
    try {
      const out = req.kind === 'card' ? await this.card(sessionId, deviceId, req, open as NonNullable<ReturnType<PromptAnswerDeps['promptOf']>>, (t) => { typed = t; })
        : req.kind === 'plan' ? await this.plan(sessionId, req, (t) => { typed = t; })
          : await this.question(sessionId, req, open);
      if (out.status === 'refused' && !typed) this.#unclaim(sessionId, id);
      return out;
    } catch (cause) {
      if (!typed) this.#unclaim(sessionId, id);
      throw cause;
    }
  }

  private async card(sessionId: string, deviceId: string, req: Extract<PromptAnswerRequest, { kind: 'card' }>, card: NonNullable<ReturnType<PromptAnswerDeps['promptOf']>>, typedNow: (t: boolean) => void): Promise<PromptAnswerResult> {
    const d = this.#deps;
    // the button is THIS device's own, found by place AND words: a watcher cannot name a button the card does not have
    let button = req.index === undefined ? undefined : card.buttons[req.index];
    if (req.index === undefined) { const same = card.buttons.filter((b) => b.label === req.label); button = same.length === 1 ? same[0] : undefined; }
    if (!button || button.label !== req.label) return refuse('bad-choice');
    if (button.pick) {
      const holder = `peer-${deviceId}`;
      if (!d.lock.acquire(sessionId, holder)) return refuse('busy');
      let outputs = 0;
      try {
        // WHY a counter of screen changes: the driver tells "Claude Code redrew after our Enter" from "nothing happened" by it (the window counts terminal updates the same way)
        const r = await answerInkMenu({ signature: button.pick.signature, index: button.pick.index, label: button.label }, {
          read: () => d.read(sessionId), write: (data) => { typedNow(true); d.write(sessionId, data); }, settle: (ms) => d.settle(sessionId, ms).then(() => { outputs++; }), now: () => d.now(), outputCount: () => outputs,
        });
        return r.ok ? { status: 'done' } : refuse(r.reason);
      } finally { d.lock.release(sessionId, holder); }
    }
    // A numbered menu: the digit picks and submits whatever the cursor is on (one byte), so it takes the SAME one-at-a-time lock as the other drivers and checks the screen still shows the button first.
    // The lock is held a moment past the keystroke (the window's own digit takes it too), so two devices answering at once cannot send two digits.
    const holder = `peer-${deviceId}`;
    if (!d.lock.acquire(sessionId, holder)) return refuse('busy');
    try {
      const screen = d.read(sessionId);
      if (!screen) return refuse('menu-gone');
      if (!screen.toLowerCase().includes(button.label.slice(0, 10).toLowerCase())) return refuse('menu-changed');
      typedNow(true);
      if (!d.write(sessionId, button.input)) return refuse('unreachable');
      if (button.submitInput) { const submit = button.submitInput; (d.after ?? ((fn, ms) => { setTimeout(fn, ms); }))(() => { d.write(sessionId, submit); }, SUBMIT_DELAY_MS); }
      await d.settle(sessionId, HOLD_AFTER_DIGIT_MS);
      return { status: 'done' };
    } finally { d.lock.release(sessionId, holder); }
  }

  private async plan(sessionId: string, req: Extract<PromptAnswerRequest, { kind: 'plan' }>, typedNow: (t: boolean) => void): Promise<PromptAnswerResult> {
    const d = this.#deps;
    // the plan menu is a terminal menu too: one device at a time, the same lock the cards use
    const holder = `peer-plan-${req.requestId}`;
    if (!d.lock.acquire(sessionId, holder)) return refuse('busy');
    try {
      const r = await answerPlanMenu(req.signature, req.answer, { read: () => d.read(sessionId), write: (data) => { typedNow(true); d.write(sessionId, data); }, settle: (ms) => d.settle(sessionId, ms), now: () => d.now() });
      if (!r.ok) return refuse(r.reason);
      // The window's own completion: release the hook's held socket with NO decision (never a deny: a deny that beat the keystroke would reject the plan just approved). That also
      // publishes the ask's resolution, which settles the card on every device.
      await d.respond(req.requestId, {});
      return { status: 'done' };
    } finally { d.lock.release(sessionId, holder); }
  }

  private async question(sessionId: string, req: Extract<PromptAnswerRequest, { kind: 'question' }>, ask: unknown): Promise<PromptAnswerResult> {
    const d = this.#deps;
    if (req.reply.kind === 'deny') return (await d.respond(req.requestId, { decision: { behavior: 'deny' } })) ? { status: 'done' } : refuse('already-answered');
    // The questions come from THIS device's own ask, never from the other device: a modified watcher cannot change what the assistant is told was asked.
    const input = (ask as { payload?: { tool_input?: { questions?: unknown } } } | null)?.payload?.tool_input;
    const questions = Array.isArray(input?.questions) ? (input?.questions as Array<{ question?: unknown }>) : null;
    if (!questions) return refuse('already-answered');
    const asked = new Set(questions.map((q) => (typeof q?.question === 'string' ? q.question : '')));
    const { answers, notes, orderedAnswers } = req.reply;
    // every answer must be to a question that was asked, and every question must be answered (the window's Submit needs the same)
    const keys = Object.keys(answers);
    if (keys.length !== asked.size || keys.some((k) => !asked.has(k))) return refuse('bad-choice');
    if (notes && Object.keys(notes).some((k) => !asked.has(k))) return refuse('bad-choice');
    const isNative = req.requestId.startsWith('native-') || req.requestId.startsWith('agy-'); // the two the question card reads ordered answers from
    const hasNotes = !!notes && Object.keys(notes).length > 0;
    const annotations = hasNotes ? Object.fromEntries(Object.entries(notes as Record<string, string>).map(([q, n]) => [q, { notes: n }])) : undefined;
    const delivered = await d.respond(req.requestId, {
      decision: { behavior: 'allow', updatedInput: { questions, answers, ...(hasNotes ? { notes, annotations } : {}), ...(isNative && orderedAnswers ? { orderedAnswers } : {}) } },
    });
    if (!delivered) return refuse('already-answered');
    return { status: 'done' };
  }
}
