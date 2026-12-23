// The super-host's background life: plugged-in keep-awake, keep running on close with a tray, the login entry, hidden start, and the quiet night update.
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { PluggedInAwake, inhibitBlocker, linuxOnBattery } from '../../src/main/mesh/super-host-awake';
import { SuperHostBackground, autostartText, clearQuietRestart, desktopExecQuote, linuxLoginItem, markQuietRestart, startsHidden, AUTOSTART_FILE, NOTICE_WORDS, type BackgroundDeps } from '../../src/main/super-host-background';
import { QuietUpdate, nightOf, quietRestartAnswer, TRIES_PER_NIGHT, type NightState, type Plan, type QuietUpdateDeps } from '../../src/main/super-host-update';
import { meshMoveInProgress, onSuperHostRole, setMoveProbe, setSuperHostRole, superHostRoleOn } from '../../src/main/mesh/super-host-role';
import { tmp } from './helpers';

const blocker = () => { const held = new Set<number>(); let n = 0; return { held, start: () => { held.add(++n); return n; }, stop: (id: number) => { held.delete(id); } }; };

describe('keep awake while plugged in', () => {
  const mk = (o: { role: boolean; battery: boolean | null | 'throw' }) => {
    const b = blocker(); const state = { ...o };
    const a = new PluggedInAwake({ roleOn: () => state.role, onBattery: () => { if (state.battery === 'throw') throw new Error('no power info'); return state.battery; }, blocker: b });
    return { a, b, state };
  };
  it('holds only with the role on AND on mains power, and lets go on battery or when the role ends', async () => {
    const { a, b, state } = mk({ role: true, battery: false });
    await a.check(); expect(b.held.size).toBe(1);
    await a.check(); expect(b.held.size).toBe(1);               // no second hold
    state.battery = true; await a.check(); expect(b.held.size).toBe(0);
    state.battery = false; await a.check(); expect(b.held.size).toBe(1);
    state.role = false; await a.check(); expect(b.held.size).toBe(0);
  });
  it('does nothing for an ordinary device and never holds when the power state is unknown or the look fails', async () => {
    const off = mk({ role: false, battery: false }); await off.a.check(); expect(off.b.held.size).toBe(0);
    const unknown = mk({ role: true, battery: null }); await unknown.a.check(); expect(unknown.b.held.size).toBe(0);
    const bad = mk({ role: true, battery: 'throw' }); await bad.a.check(); expect(bad.b.held.size).toBe(0);
  });
  it('a look that fails while the computer is held lets the hold go instead of forgetting it', async () => {
    const { a, b, state } = mk({ role: true, battery: false });
    await a.check(); expect(b.held.size).toBe(1);
    state.battery = 'throw'; await a.check();
    expect(b.held.size).toBe(0); expect(a.holding).toBe(false);
  });
});

describe('reading the power state on Linux', () => {
  const supply = (root: string, name: string, files: Record<string, string>) => { fs.mkdirSync(path.join(root, name), { recursive: true }); for (const [f, v] of Object.entries(files)) fs.writeFileSync(path.join(root, name, f), v); };
  it('tells battery, mains, charging, no battery and a wireless mouse apart', async () => {
    const r = tmp('power-');
    expect(await linuxOnBattery(path.join(r, 'missing'))).toBeNull();
    expect(await linuxOnBattery(r)).toBe(false);                                   // no battery at all: a desktop is plugged in
    supply(r, 'BAT0', { type: 'Battery', status: 'Discharging' }); supply(r, 'AC', { type: 'Mains', online: '0' });
    expect(await linuxOnBattery(r)).toBe(true);
    fs.writeFileSync(path.join(r, 'AC', 'online'), '1');
    expect(await linuxOnBattery(r)).toBe(false);
    fs.writeFileSync(path.join(r, 'AC', 'online'), '0'); fs.writeFileSync(path.join(r, 'BAT0', 'status'), 'Charging');
    expect(await linuxOnBattery(r)).toBe(false);
    const d = tmp('power-mouse-'); supply(d, 'hid-mouse', { type: 'Battery', scope: 'Device', status: 'Discharging' });
    expect(await linuxOnBattery(d)).toBe(false);                                   // a mouse's battery is not this computer's
  });
});

describe('the role as one shared answer', () => {
  afterEach(() => { setSuperHostRole(false); setMoveProbe(null); });
  it('tells followers once per change and reports a move only while the probe says so', () => {
    const seen: boolean[] = []; const off = onSuperHostRole((o) => seen.push(o));
    setSuperHostRole(true); setSuperHostRole(true); setSuperHostRole(false); off(); setSuperHostRole(true);
    expect(seen).toEqual([true, false]);
    expect(superHostRoleOn()).toBe(true);
    expect(meshMoveInProgress()).toBe(false);
    let moving = true; setMoveProbe(() => moving);
    expect(meshMoveInProgress()).toBe(true); moving = false; expect(meshMoveInProgress()).toBe(false);
    setMoveProbe(() => { throw new Error('x'); }); expect(meshMoveInProgress()).toBe(true);   // cannot be asked: wait
  });
});

describe('closing the window on the super-host', () => {
  const world = (o: { platform?: NodeJS.Platform; host?: boolean; trayFails?: boolean } = {}) => {
    const calls = { quit: 0, open: 0, notices: [] as string[], login: [] as boolean[], trays: 0, destroyed: 0 }; let menu: { open(): void; quit(): void } | null = null;
    const d: BackgroundDeps = {
      platform: o.platform ?? 'linux', userData: tmp('bg-'),
      makeTray: (m) => { if (o.trayFails) return null; calls.trays++; menu = m; return { destroy: () => { calls.destroyed++; } }; },
      trayHostPresent: async () => o.host ?? true,
      openWindow: () => { calls.open++; }, quitApp: () => { calls.quit++; },
      showNotice: (_t, body) => { calls.notices.push(body); }, loginItem: { set: async (on) => { calls.login.push(on); } }, log: () => undefined,
    };
    return { bg: new SuperHostBackground(d), calls, menu: () => menu!, d };
  };
  it('keeps running with a tray icon when the role is on; an ordinary device quits as always', async () => {
    const w = world();
    expect(w.bg.holdOnClose()).toBe(false);                           // role never turned on
    await w.bg.roleChanged(true);
    expect(w.bg.holdOnClose()).toBe(true);
    expect(w.calls.trays).toBe(1);
    expect(w.calls.quit).toBe(0);                                      // close does not call quit
  });
  it('the tray menu opens a window and Quit really quits, after which nothing is held', async () => {
    const w = world(); await w.bg.roleChanged(true);
    w.menu().open(); expect(w.calls.open).toBe(1);
    w.menu().quit(); expect(w.calls.quit).toBe(1);
    expect(w.bg.holdOnClose()).toBe(false);
  });
  it('turning the role off removes the tray and the login entry and quits on close again; turning it on makes the entry', async () => {
    const w = world(); await w.bg.roleChanged(true); await w.bg.roleChanged(false);
    expect(w.calls.login).toEqual([true, false]);
    expect(w.calls.destroyed).toBe(1);
    expect(w.bg.holdOnClose()).toBe(false);
  });
  it('does not hide the app when there is no way back: no tray host on Linux, or a tray that could not be made', async () => {
    const a = world({ host: false }); await a.bg.roleChanged(true); expect(a.bg.holdOnClose()).toBe(false);
    const b = world({ trayFails: true }); await b.bg.roleChanged(true); expect(b.bg.holdOnClose()).toBe(false);
    const c = world({ platform: 'darwin', host: false }); await c.bg.roleChanged(true); expect(c.bg.holdOnClose()).toBe(true);   // only Linux needs a tray host
  });
  it('a start with no window shows the window when no tray icon could be made, and stays hidden when one was', async () => {
    const a = world({ host: false }); await a.bg.roleFoundAtStart(true); expect(a.calls.open).toBe(1);
    const b = world({ trayFails: true }); await b.bg.roleFoundAtStart(true); expect(b.calls.open).toBe(1);
    const c = world(); await c.bg.roleFoundAtStart(true); expect(c.calls.open).toBe(0);
    const e = world({ host: false }); await e.bg.roleFoundAtStart(false); expect(e.calls.open).toBe(0);   // an ordinary start already has its window
  });
  it('the login entry quotes a program path the way the desktop-entry rules say', () => {
    expect(desktopExecQuote('/opt/You Coded/youcoded')).toBe('"/opt/You Coded/youcoded"');
    expect(desktopExecQuote('/a/$b`c"d\\e%f')).toBe('"/a/\\\\$b\\\\`c\\\\"d\\\\\\\\e%%f"');
  });
  it('shows the one-line notice the first time only', async () => {
    const w = world(); await w.bg.roleChanged(true);
    expect(await w.bg.onAllWindowsClosed()).toBe(true);
    expect(await w.bg.onAllWindowsClosed()).toBe(true);
    expect(w.calls.notices).toEqual([NOTICE_WORDS.body]);
    const again = new SuperHostBackground(w.d); await again.roleChanged(true); await again.onAllWindowsClosed();
    expect(w.calls.notices.length).toBe(1);                            // remembered across restarts
  });
});

describe('start at login and the hidden start', () => {
  it('writes an autostart entry with the background flag and removes only an entry it made', async () => {
    const cfg = tmp('autostart-'); const item = linuxLoginItem({ configDir: cfg, execLine: '"/opt/YouCoded/youcoded"' });
    await item.set(true);
    const file = path.join(cfg, 'autostart', AUTOSTART_FILE);
    expect(fs.readFileSync(file, 'utf8')).toBe(autostartText('"/opt/YouCoded/youcoded"'));
    expect(fs.readFileSync(file, 'utf8')).toContain('--background');
    await item.set(false); expect(fs.existsSync(file)).toBe(false);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '[Desktop Entry]\nName=mine\n');
    await item.set(false); expect(fs.existsSync(file)).toBe(true);     // made by hand: untouched
  });
  it('starts without a window only with the role on, for the flag or a fresh quiet-update marker', async () => {
    const ud = tmp('hidden-'); const now = 1_000_000;
    expect(await startsHidden({ argv: ['x', '--background'], userData: ud, roleOn: false, now })).toBe(false);
    expect(await startsHidden({ argv: ['x', '--background'], userData: ud, roleOn: true, now })).toBe(true);
    expect(await startsHidden({ argv: ['x'], userData: ud, roleOn: true, now })).toBe(false);
    await markQuietRestart(ud, now - 60_000);
    expect(await startsHidden({ argv: ['x'], userData: ud, roleOn: true, now })).toBe(true);
    expect(await startsHidden({ argv: ['x'], userData: ud, roleOn: true, now })).toBe(false);   // used up
    await markQuietRestart(ud, now - 3_600_000);
    expect(await startsHidden({ argv: ['x'], userData: ud, roleOn: true, now })).toBe(false);   // stale
    // a restart that did not happen takes its marker back, so the person's next manual launch shows a window
    await markQuietRestart(ud, now - 1_000); await clearQuietRestart(ud);
    expect(await startsHidden({ argv: ['x'], userData: ud, roleOn: true, now })).toBe(false);
  });
});

describe('the last look before the quiet update closes chats', () => {
  it('says go when nothing is running and no when a reply or a move began meanwhile', async () => {
    let busy = false; const ask = quietRestartAnswer(() => busy);
    expect(await ask()).toEqual({ close: true, reopen: true });
    busy = true; expect((await ask()).close).toBe(false);
  });
});

describe('the quiet night update', () => {
  const at = (h: number, m = 0, day = 10) => new Date(2030, 0, day, h, m).getTime();
  const mk = (o: { now: number; plan?: Plan; reply?: boolean; move?: boolean; role?: boolean }) => {
    let state: NightState = {}; const logs: string[] = []; let restarts = 0;
    const s = { now: o.now, plan: o.plan ?? 'install', reply: !!o.reply, move: !!o.move, role: o.role ?? true };
    const d: QuietUpdateDeps = { roleOn: () => s.role, now: () => s.now, anyReplyRunning: () => s.reply, moveInProgress: () => s.move, plan: async () => s.plan, restart: async () => { restarts++; return { restarting: true }; }, readState: async () => state, writeState: async (n) => { state = n; }, log: (w) => logs.push(w) };
    return { q: new QuietUpdate(d), s, logs, restarts: () => restarts, state: () => state };
  };
  it('only looks between three and five in the morning, and only with the role on', async () => {
    expect(nightOf(at(2, 59))).toBeNull(); expect(nightOf(at(3))).toBe('2030-01-10'); expect(nightOf(at(4, 59))).toBe('2030-01-10'); expect(nightOf(at(5))).toBeNull();
    const w = mk({ now: at(14) }); expect(await w.q.look()).toBe('not-now'); expect(w.restarts()).toBe(0);
    const off = mk({ now: at(3, 30), role: false }); expect(await off.q.look()).toBe('not-now');
  });
  it('a computer asleep at three that wakes at twenty to four updates then; one that wakes after five waits', async () => {
    const w = mk({ now: at(3, 40) }); expect(await w.q.look()).toBe('restarting'); expect(w.restarts()).toBe(1);
    const late = mk({ now: at(5, 10) }); expect(await late.q.look()).toBe('not-now'); expect(late.restarts()).toBe(0);
  });
  it('never restarts during a reply or a move and tries again a minute later', async () => {
    const w = mk({ now: at(3, 5), reply: true });
    expect(await w.q.look()).toBe('busy');
    w.s.reply = false; w.s.move = true; w.s.now = at(3, 6); expect(await w.q.look()).toBe('busy');
    w.s.move = false; w.s.now = at(3, 7); expect(await w.q.look()).toBe('restarting'); expect(w.restarts()).toBe(1);
  });
  it('a long reply that lasts the whole night blocks it, and the next night starts fresh', async () => {
    const w = mk({ now: at(3), reply: true });
    for (let m = 0; m < 120; m += 30) { w.s.now = at(3, m); expect(await w.q.look()).toBe('busy'); }
    expect(w.restarts()).toBe(0);
    w.s.reply = false; w.s.now = at(3, 10, 11); expect(await w.q.look()).toBe('restarting');
  });
  it('gives up after its tries for the night so a failing install cannot loop, and says once when a person is needed', async () => {
    const w = mk({ now: at(3, 1) });
    for (let i = 0; i < TRIES_PER_NIGHT; i++) { w.s.now = at(3, 1 + i); expect(await w.q.look()).toBe('restarting'); }
    w.s.now = at(3, 30); expect(await w.q.look()).toBe('gave-up'); expect(w.restarts()).toBe(TRIES_PER_NIGHT);
    const p = mk({ now: at(3, 1), plan: 'needs-password' });
    expect(await p.q.look()).toBe('needs-password'); p.s.now = at(3, 2); expect(await p.q.look()).toBe('needs-password');
    expect(p.logs).toEqual(['quiet-update-needs-a-person']); expect(p.restarts()).toBe(0);
    const n = mk({ now: at(3, 1), plan: 'nothing' }); expect(await n.q.look()).toBe('nothing');
  });
  it('treats a daylight-saving morning like any other', async () => {
    const was = process.env.TZ; process.env.TZ = 'America/New_York';
    try {
      const spring = new Date(2030, 2, 10, 3, 30).getTime();                 // the clocks jumped from 2:00 to 3:00 that morning
      expect(nightOf(spring)).toBe('2030-03-10');
      const w = mk({ now: spring }); expect(await w.q.look()).toBe('restarting');
      const fall = new Date(2030, 10, 3, 3, 30).getTime();                    // the clocks repeated 1:00 to 2:00 that morning
      expect(nightOf(fall)).toBe('2030-11-03');
    } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
  });
});

describe('the windowless super-host holding the computer awake', () => {
  const rig = () => {
    const asked: string[] = []; const logged: string[] = []; const kids: EventEmitter[] = [];
    const blocker = inhibitBlocker((w) => logged.push(w), ((_cmd: string, args: string[]) => { asked.push(args[0]); const c = new EventEmitter(); kids.push(c); return c; }) as never);
    return { asked, logged, kids, blocker };
  };
  it('asks for the idle hold when the sleep hold is refused (nobody logged in), and says so', () => {
    const r = rig();
    r.blocker.start('prevent-app-suspension');
    r.kids[0].emit('exit', 1);
    expect(r.asked).toEqual(['--what=sleep', '--what=idle']);
    r.kids[1].emit('exit', 1);
    expect(r.asked).toHaveLength(2);
    expect(r.logged.at(-1)).toContain('may still sleep');
  });
  it('asks nothing more after it let go', () => {
    const r = rig();
    r.blocker.stop(r.blocker.start('prevent-app-suspension'));
    r.kids[0].emit('exit', 1);
    expect(r.asked).toEqual(['--what=sleep']);
  });
});
