// engine.ts — keeps the synced settings the same on every device, through the Mesh's personal records.
//
// HOW: each item of each row is one record `rec:pref:<row>:<item>` holding JSON ('' = removed); the newer edit wins per item.
// `seen` is what this device and the Mesh last agreed on: an item that differs from it was changed here, one the Mesh differs from was
// changed elsewhere. WHY not timestamps in every store: most stores keep none, and this needs nothing from them.
import fs from 'node:fs';
import { reportFailure } from '../report-failure';
import { atomicWrite } from '../atomic-write';
import { readStoreFile } from '../store-file';
import { prefRows, onPrefsChanged, takeStoreResets, type PrefRow } from './bus';

export interface PrefsMesh {
  settingsOf(key: string): Promise<Record<string, unknown>>;
  settingTimesOf(key: string): Promise<Record<string, number>>;
  setSetting(key: string, field: string, value: string, at?: number, keepAt?: boolean): Promise<boolean>;
  recordSettings(): Promise<Array<{ key: string }>>;
  onRecordChange(cb: (key: string) => void): () => void;
  onLogStart?(cb: () => void): () => void;
  /** Did this device make the set of devices (false for one that joined it)? */
  isFirstDeviceOfSet?(): boolean;
}

/** WHY so long: a setting dragged or typed must travel once, not once per step. */
const QUIET_MS = 10_000;
/** Something changed again and again still travels this often. */
const MAX_WAIT_MS = 60_000;
const PREFIX = 'rec:pref:';
const MAX_ITEM = 150;
const MAX_VALUE = 32_000;
export const THEME_SWITCH_ROW = 'themeSync';

interface State {
  seen: Record<string, string>;
  /** Changed here and not yet sent: the value and when the person made it. */
  pending: Record<string, { raw: string; at: number }>;
  /** Sent without knowing when it was set: kept in the replaced file if another device's value takes its place. */
  untimed: Record<string, true>;
  /** Rows whose store was reset: until the next pass has read them, nothing in them counts as the person's change. */
  fresh: Record<string, true>;
  /** Has a full pass ever run? Before that nothing is timed: what is here was here before sync. */
  ran: boolean;
}

/** The same value is the same text, whatever order its keys were written in. */
function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
    : x));
}

export interface PrefsSync {
  stop(): void;
  /** Send and apply everything now. */
  now(): Promise<void>;
}

export function startPrefsSync(mesh: PrefsMesh, o: {
  stateFile: string;
  /** Values replaced by another device's are appended here: nothing a person set is lost without a trace. */
  replacedFile: string;
  now?: () => number;
  quietMs?: number;
  maxWaitMs?: number;
  /** Told at a start with theme sync on, and at each switch after. Resolves false when it could not be done: told again at the next pass. */
  onThemeSwitch?: (on: boolean) => Promise<boolean>;
  /** THE one notice that values from another device were written here, with the rows that took them. */
  onArrived?: (rows: string[]) => void;
}): PrefsSync {
  const now = o.now ?? Date.now;
  const quiet = o.quietMs ?? QUIET_MS;
  const maxWait = o.maxWaitMs ?? MAX_WAIT_MS;
  let stopped = false;
  let state: State | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let firstWaiting = 0;
  /** What onThemeSwitch last accepted in this run; off is where a run starts. */
  let themeTold = false;

  const load = (): State => {
    if (state) return state;
    let saved: Partial<State> | null = null;
    try { saved = readStoreFile<State>(o.stateFile) ?? null; } catch { /* benign: unreadable reads as never synced, where the other devices' values win and ours are backed up */ }
    return (state = { seen: saved?.seen ?? {}, pending: saved?.pending ?? {}, untimed: saved?.untimed ?? {}, fresh: saved?.fresh ?? {}, ran: saved?.ran === true });
  };
  const save = async (): Promise<void> => { await atomicWrite(o.stateFile, JSON.stringify(load())); };
  const enqueue = (what: string, fn: () => Promise<void>): Promise<void> => {
    const run = queue.then(() => (stopped ? undefined : fn()));
    queue = run.catch((cause) => reportFailure({ what, cause, where: 'synced-prefs' }));
    return queue.then(() => undefined);
  };

  const keyOf = (row: string, item: string): string => `${PREFIX}${row}:${item}`;
  const intact = async (file: string): Promise<boolean> => {
    let text: string;
    try { text = await fs.promises.readFile(file, 'utf8'); } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ENOENT'; }
    try { JSON.parse(text); return true; } catch { return false; /* benign: empty or damaged, which is what is asked */ }
  };
  /** WHY: a store started afresh would otherwise send "everything was removed" to every device. Forgetting what was agreed makes the values come back from them. */
  async function forgetReset(): Promise<void> {
    const s = load();
    const reset = new Set(takeStoreResets());
    for (const row of prefRows()) {
      const file = row.file?.();
      if (!file || (!reset.has(file) && await intact(file))) continue;
      const prefix = keyOf(row.name, '');
      for (const held of [s.seen, s.pending, s.untimed]) {
        for (const k of Object.keys(held)) if (k.startsWith(prefix)) { delete held[k]; s.fresh[row.name] = true; }
      }
    }
  }
  async function themeOn(): Promise<boolean> {
    const row = prefRows().find((r) => r.name === THEME_SWITCH_ROW);
    return (await row?.read())?._ === true;
  }
  /** This device's items of a row as keys and texts, `''` for one that was here before and is gone. */
  async function localOf(row: PrefRow): Promise<Map<string, string> | null> {
    let items = await row.read();
    await forgetReset();
    if (!items) return null;
    const prefix = keyOf(row.name, '');
    const synced = Object.keys(load().seen).some((k) => k.startsWith(prefix));
    if (!synced && row.defaults && canonical(items) === canonical(row.defaults)) items = {};
    const out = new Map<string, string>();
    for (const [item, v] of Object.entries(items)) {
      if (v === undefined || item.length > MAX_ITEM) continue;
      const raw = canonical(v);
      if (raw.length <= MAX_VALUE) out.set(keyOf(row.name, item), raw);
    }
    for (const [k, v] of Object.entries(load().seen)) if (!row.noRemoval && k.startsWith(prefix) && !out.has(k) && v !== '') out.set(k, '');
    return out;
  }

  /** Remember when each local change was made, before it is sent: the app may close first. */
  async function stamp(): Promise<void> {
    const s = load();
    if (!s.ran) return;
    const switchKey = keyOf(THEME_SWITCH_ROW, '_');
    const wasOn = (s.pending[switchKey]?.raw ?? s.seen[switchKey]) === 'true';
    // the switch first, as in a pass: a look changed while theme sync is off is this device's own, and must not be timed as news for the others
    for (const row of [...prefRows()].sort((a, b) => Number(b.name === THEME_SWITCH_ROW) - Number(a.name === THEME_SWITCH_ROW))) {
      if (row.gate === 'theme' && (s.pending[switchKey]?.raw ?? s.seen[switchKey]) !== 'true') continue;
      const mine = await localOf(row);
      if (!mine || s.fresh[row.name]) continue;
      for (const [key, raw] of mine) {
        if (raw === (s.seen[key] ?? '')) { delete s.pending[key]; continue; }
        if (s.pending[key]?.raw !== raw) s.pending[key] = { raw, at: now() };
      }
    }
    // Switching theme sync on here makes THIS device's look the one that goes everywhere.
    if (!wasOn && s.pending[switchKey]?.raw === 'true') {
      for (const row of prefRows().filter((r) => r.gate === 'theme')) {
        for (const [key, raw] of (await localOf(row)) ?? []) { delete s.seen[key]; s.pending[key] = { raw, at: s.pending[switchKey].at }; }
      }
    }
    await save();
  }

  async function reconcileRow(row: PrefRow, inMesh: Set<string>, arrived: string[]): Promise<void> {
    const s = load();
    const mine = await localOf(row);
    if (!mine) return;
    const prefix = keyOf(row.name, '');
    const changes: Record<string, unknown> = {};
    // A device nobody touched here takes what the others have, defaults they removed included: merging would bring those back everywhere.
    if (row.defaults && mine.size === 0 && !Object.keys(s.seen).some((k) => k.startsWith(prefix)) && [...inMesh].some((k) => k.startsWith(prefix))
      && canonical(await row.read()) === canonical(row.defaults)) {
      for (const item of Object.keys(row.defaults)) if (!(await mesh.settingsOf(keyOf(row.name, item))).pref) changes[item] = undefined;
    }
    const dropped = Object.keys(changes).length > 0;
    const keys = new Set([...mine.keys(), ...[...inMesh].filter((k) => k.startsWith(prefix))]);
    const applied = new Map<string, string>();
    const replaced: Array<{ key: string; value: string }> = [];
    // WHY 2 and 1: a value nobody timed (there before sync) loses to any real change, and of two such the device that made the set wins.
    const untimed = mesh.isFirstDeviceOfSet?.() ? 2 : 1;
    for (const key of keys) {
      const raw = mine.get(key) ?? '';
      const known = s.seen[key];
      const theirs = (await mesh.settingsOf(key)).pref;
      const pending = s.pending[key]?.raw === raw ? s.pending[key].at : undefined;
      if (typeof theirs !== 'string') {
        if (raw === '' && !known) continue;
        await mesh.setSetting(key, 'pref', raw, pending ?? untimed, true);
        if (pending === undefined) s.untimed[key] = true;
        s.seen[key] = raw; delete s.pending[key];
        continue;
      }
      // this device went without it by itself: it falls back here, and hears of the next change
      if (row.noRemoval && raw === '' && known === theirs) continue;
      if (theirs === raw) { s.seen[key] = raw; delete s.pending[key]; continue; }
      const theirsAt = (await mesh.settingTimesOf(key)).pref ?? 0;
      const changedHere = pending !== undefined ? pending > theirsAt : known !== undefined && known === theirs;
      if (changedHere) {
        await mesh.setSetting(key, 'pref', raw, pending ?? now(), true);
        s.seen[key] = raw; delete s.pending[key];
        continue;
      }
      if (raw !== '' && (raw !== known || s.untimed[key])) replaced.push({ key, value: raw });
      let value: unknown;
      if (theirs !== '') { try { value = JSON.parse(theirs); } catch { continue; /* benign: not a value this build can read; ours stays */ } }
      changes[key.slice(prefix.length)] = value;
      applied.set(key, theirs);
      delete s.pending[key]; delete s.untimed[key];
    }
    if (replaced.length > 0) await keep(replaced);
    delete s.fresh[row.name];
    if (applied.size === 0 && !dropped) return;
    await row.apply(changes);
    // WHY read back: what the row could not hold (a full list, a theme whose files are not here yet) must not later read as removed or changed here.
    const after = await row.read();
    takeStoreResets(); // a first write finds no file, which is no reset
    let took = dropped;
    for (const [key, theirs] of applied) {
      const got = after?.[key.slice(prefix.length)];
      // WHY what is here and not what was sent: a row that keeps its own order or keeps an old value would otherwise look newly changed, and send it, for ever
      if (got === undefined) { if (theirs === '') s.seen[key] = ''; else delete s.seen[key]; }
      else s.seen[key] = row.noRemoval ? theirs : canonical(got);
      if ((got === undefined ? '' : canonical(got)) !== (mine.get(key) ?? '')) took = true;
    }
    if (took) arrived.push(row.name);
  }

  async function keep(list: Array<{ key: string; value: string }>): Promise<void> {
    let old: unknown[] = [];
    try { old = readStoreFile<{ replaced?: unknown[] }>(o.replacedFile)?.replaced ?? []; } catch { return; /* benign: the file is there and unreadable; never overwrite it */ }
    const at = new Date(now()).toISOString();
    await atomicWrite(o.replacedFile, JSON.stringify({ replaced: [...old, ...list.map((l) => ({ ...l, at }))].slice(-500) }, null, 1));
  }

  async function reconcileAll(): Promise<void> {
    const inMesh = new Set((await mesh.recordSettings()).map((r) => r.key).filter((k) => k.startsWith(PREFIX)));
    // the theme switch first: it decides which rows travel
    const all = prefRows().sort((a, b) => Number(b.name === THEME_SWITCH_ROW) - Number(a.name === THEME_SWITCH_ROW));
    const arrived: string[] = [];
    try {
      for (const row of all) {
        if (row.gate === 'theme' && !(await themeOn())) continue;
        await reconcileRow(row, inMesh, arrived);
      }
      // WHY even when a later row failed: what was written must still show
    } finally { if (arrived.length > 0) o.onArrived?.(arrived); }
    load().ran = true;
    await save();
    const on = await themeOn();
    if (o.onThemeSwitch && on !== themeTold && await o.onThemeSwitch(on)) themeTold = on;
  }

  const run = (): Promise<void> => enqueue('keep your settings the same on your other devices (they stay as they are here; tried again at the next change)', reconcileAll);
  function later(): void {
    if (stopped) return;
    const t = Date.now();
    if (!timer) firstWaiting = t; else clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void run(); }, Math.max(0, Math.min(quiet, firstWaiting + maxWait - t)));
    timer.unref?.();
  }

  const offLocal = onPrefsChanged(() => { void enqueue('note a changed setting (it is sent at the next start)', stamp); later(); });
  const offMesh = mesh.onRecordChange((key) => { if (key.startsWith(PREFIX)) void run(); });
  const offStart = mesh.onLogStart?.(() => { void run(); });
  later();
  return {
    stop: () => { stopped = true; if (timer) clearTimeout(timer); offLocal(); offMesh(); offStart?.(); },
    now: run,
  };
}
