// One press of a move button, on every computer that hears of it. The screen makes the id; a Cancel or a person's close marks the press dead, and nothing it asked for is handed over, taken over or started after that.
// WHY no times anywhere: a close or a Cancel reaches only the presses that exist when it arrives, so a later press can never inherit one, whatever the computers' clocks say.

interface Press {
  chat: string;
  /** Made by this computer's own screen. */
  mine: boolean;
  /** Where the chat was asked to go (only on the computer that asked). */
  to?: string;
  /** When it was pressed (only on the computer that asked). */
  at?: number;
  /** Which computer had the chat when this was pressed (only on the computer that asked; set once, kept through retries). */
  from?: string;
  /** This computer has said it can run the chat this press hands it. */
  ready: boolean;
  /** What that yes was about (model, folder, sign-in were asked then): the same question is not asked twice for one press. */
  can?: string;
  dead: boolean;
  /** Dead by the person's own act here, which needs no words. */
  silent: boolean;
  closed: boolean;
  ended: AbortController;
}

const REMEMBERED = 500;

export class Presses {
  readonly #all = new Map<string, Press>();

  of(chat: string, id: string, mine = false): Press {
    let p = this.#all.get(id);
    if (!p) {
      p = { chat, mine, ready: false, dead: false, silent: false, closed: false, ended: new AbortController() };
      this.#all.set(id, p);
      if (this.#all.size > REMEMBERED) this.#all.delete(this.#all.keys().next().value as string);
    }
    return p;
  }
  get(id: string | undefined): Press | undefined { return id === undefined ? undefined : this.#all.get(id); }
  private kill(p: Press, silent: boolean): void { if (p.dead) return; p.dead = true; p.silent = silent; p.ended.abort(); }
  /** The person pressed Cancel. It may arrive before anything else said about the press. */
  cancel(chat: string, id: string): void { this.kill(this.of(chat, id), true); }
  /** The presses for this chat that exist now: what a close heard of now can be about. */
  existing(chat: string): string[] { return [...this.#all].filter(([, p]) => p.chat === chat).map(([id]) => id); }
  /** A person closed the chat: `here` on this computer, else on another. `only`: the presses that existed when the close was first heard of. */
  closed(chat: string, here: boolean, only?: readonly string[]): void {
    for (const id of only ?? this.existing(chat)) { const p = this.#all.get(id); if (p?.chat === chat) { p.closed = true; this.kill(p, here && p.mine); } }
  }
  /** The same, for a press whose hand-over is already written: the chat has moved, so only a close still counts. */
  closedOff(id: string | undefined): 'cancelled' | 'error' | null { return this.get(id)?.closed ? this.refusal(id) : null; }
  /** Why nothing more may happen for this press, or null. `error` (the general sentence) is for a close made on another computer: the person asking here is not left with silence. */
  refusal(id: string | undefined): 'cancelled' | 'error' | null { const p = this.get(id); return !p?.dead ? null : p.silent ? 'cancelled' : 'error'; }
}
