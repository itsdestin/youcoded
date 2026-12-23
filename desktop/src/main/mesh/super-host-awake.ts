// A super-host keeps its computer awake ONLY while it is plugged in (owner, 2026-12-19). On battery the computer sleeps as it normally would.
// Only SYSTEM sleep is blocked ('prevent-app-suspension'), never the screen: the display can still turn off.
// This is the second hold the app takes; the first (awake.ts) is per running reply and is unchanged. The two are independent ids on the same blocker.
//
// The decision is a small object with every outside thing passed in, so a test drives it without timers, a battery or Electron.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import type { AwakeBlocker } from './awake';

export interface PluggedInDeps {
  roleOn(): boolean;
  /** true = running on battery; false = plugged in (or a computer with no battery); null = cannot tell. */
  onBattery(): Promise<boolean | null> | boolean | null;
  blocker: AwakeBlocker;
  log?: (what: string) => void;
}

export class PluggedInAwake {
  #id: number | null = null;
  #reported = false;
  constructor(private readonly d: PluggedInDeps) {}
  get holding(): boolean { return this.#id !== null; }
  /** One look: take or let go of the hold. Never throws (it runs in a timer). Not knowing the power state means NOT holding: a laptop must never be kept awake on battery by a failed read. */
  async check(): Promise<void> {
    try {
      let want = false;
      if (this.d.roleOn()) want = (await this.d.onBattery()) === false;
      if (want && this.#id === null) this.#id = this.d.blocker.start('prevent-app-suspension');
      else if (!want) this.release();
      this.#reported = false;
    } catch (cause) {
      if (!this.#reported) { this.#reported = true; this.d.log?.(cause instanceof Error ? cause.message : 'plugged-in keep-awake failed'); }
      // WHY released, not just forgotten (review): dropping the id without stopping the blocker left the computer held awake for ever
      this.release();
    }
  }
  release(): void {
    if (this.#id === null) return;
    const id = this.#id; this.#id = null;
    this.d.blocker.stop(id);
  }
}

/** Looks every `everyMs` (a plug or unplug is noticed within that time). The timer never keeps the process alive. Returns a stop that lets go of the hold. */
export function startPluggedInAwake(d: PluggedInDeps, everyMs = 15_000): { stop(): void; check(): Promise<void> } {
  const a = new PluggedInAwake(d);
  const t = setInterval(() => { void a.check(); }, everyMs); t.unref?.();
  void a.check();
  return { stop: () => { clearInterval(t); a.release(); }, check: () => a.check() };
}

/** Linux power state read from the kernel's own files. A computer with no battery counts as plugged in. */
export async function linuxOnBattery(root = '/sys/class/power_supply'): Promise<boolean | null> {
  let names: string[];
  try { names = await fs.promises.readdir(root); } catch { return null; /* benign: no such folder means we cannot tell */ }
  const read = async (n: string, f: string): Promise<string> => (await fs.promises.readFile(path.join(root, n, f), 'utf8').catch(() => '' /* benign: a missing file reads as empty */)).trim();
  let battery = false; let mains = false; let charging = false;
  for (const n of names) {
    const type = await read(n, 'type');
    if (type === 'Battery' && (await read(n, 'scope')) !== 'Device') { // scope Device = a wireless mouse or headset, not this computer
      battery = true;
      const s = await read(n, 'status');
      if (s === 'Charging' || s === 'Full') charging = true;
    } else if (type === 'Mains' || type === 'USB') { if ((await read(n, 'online')) === '1') mains = true; }
  }
  if (!battery) return false;
  return !(mains || charging);
}

/** Blocks system sleep through systemd for as long as it is held. The helper ends by itself if this process dies, so a crash never leaves the computer awake.
 *  WHY the second try: with nobody logged in (the usual super-host) systemd's own rules refuse a 'sleep' block but allow an 'idle' one, which stops the computer dozing off by itself; a refusal is silent otherwise. */
export function inhibitBlocker(log?: (what: string) => void, start_ = spawn): AwakeBlocker {
  const kids = new Map<number, ReturnType<typeof spawn>>(); let next = 0;
  const hold = (id: number, what: 'sleep' | 'idle'): void => {
    const c = start_('systemd-inhibit', [`--what=${what}`, '--who=YouCoded', '--why=This computer is the super-host and is plugged in', '--mode=block', 'sh', '-c', `while kill -0 ${process.pid} 2>/dev/null; do sleep 5; done`], { stdio: 'ignore', detached: true /* WHY: its own process group, so stop() ends the whole helper (inhibit, sh and the sleep), not only the first program */ });
    kids.set(id, c);
    c.on('error', () => log?.('systemd-inhibit is not available, so this computer may still sleep'));
    c.on('exit', (code) => {
      if (kids.get(id) !== c || !code) return; // let go by stop(), or ended by a signal
      if (what === 'sleep') { log?.('sleep hold refused with nobody logged in; holding off idle sleep only'); hold(id, 'idle'); }
      else log?.('this computer refused to be held awake, so it may still sleep');
    });
  };
  return {
    start() { const id = ++next; hold(id, 'sleep'); return id; },
    stop(id) { const c = kids.get(id); kids.delete(id); if (c?.pid) { try { process.kill(-c.pid); } catch { try { process.kill(c.pid); } catch { /* benign: it already ended */ } } } },
  };
}
