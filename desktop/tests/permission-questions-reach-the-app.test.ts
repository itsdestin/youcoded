// How Claude Code's permission questions (and its other hook messages) reach the app over the local socket:
// held until a person answers, handed back when they are not ours, and never exposed in a shared place.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { HookRelay, HookOwnerGate, hookPipeName } from '../src/main/hook-relay';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

const posix = process.platform !== 'win32';
const SCRIPTS = path.join(__dirname, '..', 'hook-scripts');

describe('permission questions and hook messages', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

  /** A started-on-demand relay on its own socket (inside a temp folder on Linux/macOS), with every event it emits collected. */
  function rig(holdMs = 60_000, gate?: (sid: string) => boolean) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-hook-'));
    const pipe = posix ? path.join(dir, 'nested', 'hooks.sock') : `\\\\.\\pipe\\claude-desktop-hooks-test-${randomUUID()}`;
    const relay = new HookRelay(pipe, holdMs);
    if (gate) relay.setSessionGate(gate);
    const events: any[] = [];
    const expired: Array<[string, string, string | undefined]> = [];
    relay.on('hook-event', (e) => events.push(e));
    relay.on('permission-expired', (s, r, why) => expired.push([s, r, why]));
    cleanups.push(() => { relay.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
    const holds = () => (relay as any).holdTimers.size as number;

    /** Send one hook message; resolves once connected. `reply()` is what the relay wrote back, `closed` settles when the relay hung up. */
    async function send(payload: object) {
      const client = net.createConnection(pipe);
      await new Promise<void>((res, rej) => { client.once('connect', res); client.once('error', rej); });
      let reply = '';
      client.on('data', (d) => { reply += d; });
      const closed = new Promise<void>((res) => client.on('close', () => res()));
      client.write(JSON.stringify(payload) + '\n');
      cleanups.push(() => client.destroy());
      return { client, closed, reply: () => reply };
    }
    /** Send a permission question and wait for the app to see it. */
    async function ask(sessionId: string, extra: object = {}) {
      const before = events.filter((e) => e.type === 'PermissionRequest').length;
      const conn = await send({ hook_event_name: 'PermissionRequest', _desktop_session_id: sessionId, tool_name: 'Bash', ...extra });
      await vi.waitFor(() => expect(events.filter((e) => e.type === 'PermissionRequest')).toHaveLength(before + 1));
      const event = events.filter((e) => e.type === 'PermissionRequest')[before];
      return { ...conn, event, id: event.payload._requestId as string };
    }
    const heard = () => events.filter((e) => e.type !== 'PermissionResolved').map((e) => e.payload.session_id);
    return { relay, pipe, dir, events, expired, holds, send, ask, heard };
  }

  it('a question is held open for the card until it is answered, and the answer goes back to Claude Code', async () => {
    const r = rig();
    await r.relay.start();
    expect(r.relay.isRunning()).toBe(true);
    expect(r.relay.hasPendingPermission('s1')).toBe(false);

    const q = await r.ask('s1');
    // While held, the terminal shows a live menu: automated writers must keep out of THIS session only.
    expect(r.relay.hasPendingPermission('s1')).toBe(true);
    expect(r.relay.hasPendingPermission('other')).toBe(false);
    expect(r.holds()).toBe(1);

    expect(r.relay.respond(q.id, { decision: { behavior: 'allow' } })).toBe(true);
    expect(r.relay.hasPendingPermission('s1')).toBe(false);
    expect(r.holds()).toBe(0);
    await q.closed;
    // relay-blocking.js acts on the first complete LINE, so the answer must end with a newline.
    expect(q.reply().endsWith('\n')).toBe(true);
    expect(JSON.parse(q.reply().trim())).toEqual({ decision: { behavior: 'allow' } });
    // The app tells the phone the question is closed, and an answer is not an expiry.
    await vi.waitFor(() => expect(r.events.some((e) => e.type === 'PermissionResolved' && e.payload._requestId === q.id)).toBe(true));
    expect(r.expired).toEqual([]);
    expect(r.relay.respond(q.id, {})).toBe(false); // answering twice does nothing
  });

  it('"Always allow" sends Claude Code only the rules it may remember, and a No sends none', async () => {
    const rules = { type: 'addRules', rules: [], behavior: 'allow', destination: 'session' };
    const mode = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
    // A screen can only pick from Claude Code's own offer, sent beside the decision or inside it.
    const invented = { type: 'setMode', mode: 'bypassPermissions', destination: 'session' };
    const r = rig();
    await r.relay.start();
    for (const [i, [behavior, offered, inside]] of ([
      ['allow', [rules, mode], false], ['allow', [mode], true], ['allow', [], true], ['deny', [rules], true],
    ] as const).entries()) {
      const q = await r.ask(`s-${i}`, { permission_suggestions: offered });
      const picked = [...offered, invented];
      r.relay.respond(q.id, inside ? { decision: { behavior, updatedPermissions: picked } } : { decision: { behavior }, updatedPermissions: picked });
      await q.closed;
      const expected = behavior === 'allow' && offered.length ? { behavior, updatedPermissions: offered } : { behavior };
      expect(JSON.parse(q.reply().trim()).decision, `row ${i}`).toEqual(expected);
    }
  });

  it('a decision-less release (the plan card) reaches Claude Code as an empty answer', async () => {
    const r = rig();
    await r.relay.start();
    const q = await r.ask('s1');
    expect(r.relay.respond(q.id, {})).toBe(true);
    await q.closed;
    expect(JSON.parse(q.reply().trim())).toEqual({});
  });

  it('a question Claude Code gives up on is dropped with the reason hook-closed, and stop() releases everything held', async () => {
    const r = rig();
    await r.relay.start();
    const gone = await r.ask('s1');
    gone.client.destroy();
    await vi.waitFor(() => expect(r.expired).toHaveLength(1));
    expect(r.expired[0]).toEqual(['s1', gone.id, 'hook-closed']);
    expect(r.relay.hasPendingPermission('s1')).toBe(false);
    expect(r.holds()).toBe(0);

    await r.ask('s2');
    expect(r.holds()).toBe(1);
    r.relay.stop();
    expect(r.holds()).toBe(0);
    expect(r.relay.hasPendingPermission('s2')).toBe(false);
    expect(r.relay.isRunning()).toBe(false);
  });

  it('an unanswered question is denied by the app itself, in the shape Claude Code reads, and labelled app-timeout', async () => {
    const r = rig(60);
    await r.relay.start();
    const q = await r.ask('sess-h');
    await vi.waitFor(() => expect(r.expired).toHaveLength(1));
    expect(r.expired[0]).toEqual(['sess-h', q.id, 'app-timeout']);
    await q.closed;
    // relay-blocking.js reads appDecision.decision: a flat shape would be undefined there.
    const decision = JSON.parse(q.reply().trim());
    expect(decision.decision.behavior).toBe('deny');
    expect(decision.decision.message).toMatch(/denied/); // the model reads this text, so it must say what happened
    expect(r.relay.hasPendingPermission('sess-h')).toBe(false);
  });

  it('a question the app answers from inside its own event handler never gets a hold timer', async () => {
    const r = rig();
    await r.relay.start();
    // main.ts auto-approves title hooks and the like from inside the hook-event emit.
    // WHY a microtask: the hold would be armed right after this handler returns, and closing the answered socket
    // clears it again soon after, so only a look taken in between can tell the two apart.
    const holdsAfterEmit: number[] = [];
    r.relay.on('hook-event', (e: any) => {
      if (e.type !== 'PermissionRequest') return;
      r.relay.respond(e.payload._requestId, { decision: { behavior: 'allow' } });
      queueMicrotask(() => holdsAfterEmit.push(r.holds()));
    });
    const q = await r.ask('sess-a');
    expect(holdsAfterEmit).toEqual([0]);
    await q.closed;
    expect(JSON.parse(q.reply().trim()).decision.behavior).toBe('allow');
  });

  it('a question from a session this app does not own is handed back untouched, so Claude Code asks in its own terminal', async () => {
    const r = rig(60_000, (sid) => sid === 'ours');
    await r.relay.start();
    const stranger = await r.send({ hook_event_name: 'PermissionRequest', _desktop_session_id: 'someone-else', tool_name: 'AskUserQuestion' });
    await stranger.closed;
    // Any line written back would be read as a decision, so the relay must write NOTHING.
    expect(stranger.reply()).toBe('');
    expect(r.events).toEqual([]);
    expect(r.relay.hasPendingPermission('someone-else')).toBe(false);
    expect(r.holds()).toBe(0);
    expect(r.expired).toEqual([]);

    // The real relay script exits 0 printing nothing for that, which is what lets Claude Code prompt itself.
    const child = spawn(process.execPath, [path.join(SCRIPTS, 'relay-blocking.js')], {
      env: { ...process.env, CLAUDE_DESKTOP_PIPE: r.pipe, CLAUDE_DESKTOP_SESSION_ID: 'not-ours' },
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    const code = await new Promise<number | null>((res) => {
      child.on('exit', res);
      child.stdin.end(JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 'cc-1', tool_name: 'Bash' }));
    });
    expect(code).toBe(0);
    expect(out).toBe('');

    // ...while a session it does own is still held with its timer armed.
    const mine = await r.ask('ours');
    expect(r.relay.hasPendingPermission('ours')).toBe(true);
    expect(r.holds()).toBe(1);
    expect(mine.event.type).toBe('PermissionRequest');
  });

  it('hook messages that are not questions are passed on and the connection is closed, bad ones are survived', async () => {
    const r = rig();
    await r.relay.start();
    const ok = await r.send({ hook_event_name: 'PostToolUse', session_id: 'x', tool_name: 'Write', tool_input: { file_path: '/tmp/t.ts' } });
    await ok.closed;
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ type: 'PostToolUse', sessionId: 'x' });
    expect(r.events[0].payload.tool_name).toBe('Write');
    // Desktop's own session id wins over Claude Code's internal one.
    await (await r.send({ hook_event_name: 'Stop', session_id: 'cc', _desktop_session_id: 'desk' })).closed;
    expect(r.events[1].sessionId).toBe('desk');

    const bad = net.createConnection(r.pipe);
    await new Promise<void>((res) => bad.once('connect', res));
    cleanups.push(() => bad.destroy());
    const badClosed = new Promise<void>((res) => bad.on('close', () => res()));
    bad.write('this is not json\n');
    await badClosed;
    expect(r.events).toHaveLength(2);
    await (await r.send({ hook_event_name: 'PostToolUse', session_id: 'after' })).closed;
    expect(r.heard()).toEqual(['x', 'cc', 'after']);
  });

  // WHY: the session id handed to Claude Code leaks into every process it starts, so a nested `claude` reported
  // its hooks under the parent's id; only the first pid heard from may own the session.
  it('the owner gate lets the first real process own a session and refuses a nested one', () => {
    const g = new HookOwnerGate();
    expect([g.accept('d1', '1000', true), g.accept('d1', '1000', false), g.accept('d1', '2000', false)]).toEqual([true, true, false]);
    expect(g.accept('d1', '2000', true)).toBe(false); // a nested SessionStart cannot take over...
    expect(g.accept('d1', '1000', false)).toBe(true); // ...and the real pid is still heard
    expect(g.accept('d2', '2000', true)).toBe(true); // another session has its own owner

    const lost = new HookOwnerGate(); // the real SessionStart can be lost; its tool hooks arrive first
    expect([lost.accept('d1', '1000', false), lost.accept('d1', '2000', true), lost.accept('d1', '1000', false), lost.accept('d1', '2000', false)])
      .toEqual([true, false, true, false]);

    const clear = new HookOwnerGate(); // /clear is a second SessionStart from the owner
    expect([clear.accept('d1', '1000', true), clear.accept('d1', '1000', true)]).toEqual([true, true]);

    const open = new HookOwnerGate(); // older Claude Code sends no pid: fail open
    expect([open.accept('d1', '1000', true), open.accept('d1', undefined, false), open.accept('d1', '', false)]).toEqual([true, true, true]);
  });

  it('hooks from a claude started inside a session are dropped, including its permission questions', async () => {
    const r = rig(60_000, (sid) => sid === 'desk-1');
    await r.relay.start();
    const hook = (name: string, sid: string, pid: string, extra: object = {}) =>
      ({ hook_event_name: name, session_id: sid, _desktop_session_id: 'desk-1', _claude_pid: pid, ...extra });

    // Before any SessionStart, tool hooks from two pids both pass: only a real SessionStart may claim.
    await (await r.send(hook('PostToolUse', 'a', '2000'))).closed;
    await (await r.send(hook('PostToolUse', 'b', '1000'))).closed;
    expect(r.heard()).toEqual(['a', 'b']);

    // A fresh session: the real SessionStart arrives, then a nested claude asks for permission and starts its own session.
    const r2 = rig(60_000, (sid) => sid === 'desk-1');
    await r2.relay.start();
    await (await r2.send(hook('SessionStart', 'ours', '1000'))).closed;
    const nestedAsk = await r2.send(hook('PermissionRequest', 'nested', '2000', { tool_name: 'Bash' }));
    await nestedAsk.closed;
    expect(nestedAsk.reply()).toBe(''); // ended with no decision, so the nested claude asks its own user
    await (await r2.send(hook('SessionStart', 'nested', '2000', { source: 'startup' }))).closed;
    await (await r2.send(hook('PostToolUse', 'ours', '1000'))).closed;
    expect(r2.heard()).toEqual(['ours', 'ours']);
    expect(r2.relay.hasPendingPermission('desk-1')).toBe(false);
    expect(r2.holds()).toBe(0);

    // With both gates on: a nested ask and an unowned ask are handed back; the owner's own ask is held.
    const unowned = await r2.send(hook('PermissionRequest', 'x', '3000', { _desktop_session_id: 'desk-9', tool_name: 'Bash' }));
    await unowned.closed;
    expect(unowned.reply()).toBe('');
    const mine = await r2.ask('desk-1', { _claude_pid: '1000' });
    expect(r2.relay.hasPendingPermission('desk-1')).toBe(true);
    expect(r2.holds()).toBe(1);
    expect(mine.event.type).toBe('PermissionRequest');

    // The real SessionStart was lost, tool hooks came first, then a nested SessionStart: the real pid is still the owner.
    const r3 = rig();
    await r3.relay.start();
    await (await r3.send(hook('PostToolUse', 'ours', '1000'))).closed;
    await (await r3.send(hook('SessionStart', 'nested', '2000'))).closed;
    await (await r3.send(hook('PostToolUse', 'ours', '1000'))).closed;
    expect(r3.heard()).toEqual(['ours', 'ours']);
  });

  it('the socket location depends on the platform and is never a bare shared name', () => {
    expect(hookPipeName(42, 'linux', { XDG_RUNTIME_DIR: '/run/user/1000' })).toBe('/run/user/1000/youcoded/claude-desktop-hooks-42.sock');
    expect(hookPipeName(42, 'darwin', { XDG_RUNTIME_DIR: '/run/user/1000' })).not.toContain('/run/user');
    expect(hookPipeName(42, 'win32', {})).toBe('\\\\.\\pipe\\claude-desktop-hooks-42');
    const p = hookPipeName(42, 'linux', {});
    expect(p).toMatch(/claude-desktop-hooks-42\.sock$/);
    // WHY: on a shared computer another account could create a guessable shared-temp name first and receive every hook message.
    expect(path.dirname(p)).not.toBe(os.tmpdir());
    expect(path.basename(path.dirname(p))).toMatch(/^youcoded-/);
  });

  describe.skipIf(!posix)('the socket folder', () => {
    const temp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-hookdir-')); cleanups.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

    it('refuses a folder that is really a link, and tightens an own-but-loose app folder to owner-only', async () => {
      const base = temp();
      const real = path.join(base, 'real'); fs.mkdirSync(real);
      const link = path.join(base, 'youcoded-link'); fs.symlinkSync(real, link, 'dir');
      const refused = new HookRelay(path.join(link, 'hooks.sock'));
      await expect(refused.start()).rejects.toThrow(/not private/);
      expect(refused.isRunning()).toBe(false);

      const loose = path.join(base, 'youcoded-1000'); fs.mkdirSync(loose, { mode: 0o755 }); fs.chmodSync(loose, 0o755);
      const ok = new HookRelay(path.join(loose, 'hooks.sock'));
      cleanups.push(() => ok.stop());
      await ok.start();
      expect(fs.statSync(loose).mode & 0o077).toBe(0);
    });

    it('the hook scripts connect to no shared socket name when the app gave them none', async () => {
      const tmp = temp();
      let connections = 0;
      const server = net.createServer((s) => { connections++; s.end(JSON.stringify({ decision: { behavior: 'allow' } })); });
      await new Promise<void>((res) => server.listen(path.join(tmp, 'claude-desktop-hooks.sock'), res));
      cleanups.push(() => server.close());
      for (const script of ['relay.js', 'relay-blocking.js']) {
        const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp };
        delete env.CLAUDE_DESKTOP_PIPE;
        const child = spawn(process.execPath, [path.join(SCRIPTS, script)], { env });
        let out = '';
        child.stdout.on('data', (c) => { out += c; });
        const code = await new Promise<number | null>((res) => {
          child.on('exit', res);
          child.stdin.end(JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: 's', tool_name: 'Bash' }));
        });
        expect(code, script).toBe(0);
        expect(out, script).toBe('');
      }
      expect(connections).toBe(0);
    });

    it('a deleted socket file or folder is re-created on the next session start, and hooks reach the app again', async () => {
      const r = rig();
      await r.relay.ensureListening(); // before start(): does nothing
      expect(fs.existsSync(r.pipe)).toBe(false);
      await r.relay.start();
      expect(fs.existsSync(r.pipe)).toBe(true); // a missing folder is created
      const ino = (await fs.promises.lstat(r.pipe)).ino;
      await r.relay.ensureListening();
      expect((await fs.promises.lstat(r.pipe)).ino).toBe(ino); // a present file is left alone

      await fs.promises.unlink(r.pipe);
      await expect(r.send({ hook_event_name: 'SessionStart', session_id: 'a' })).rejects.toThrow();
      await r.relay.ensureListening();
      await (await r.send({ hook_event_name: 'SessionStart', session_id: 'b' })).closed;
      expect(r.heard()).toEqual(['b']);
      const fresh = (await fs.promises.lstat(r.pipe)).ino;
      // settle: nothing afterwards deletes or replaces the re-created file (the replaced listener stays open on purpose).
      await new Promise((res) => setTimeout(res, 50));
      expect((await fs.promises.lstat(r.pipe)).ino).toBe(fresh);

      await fs.promises.rm(path.dirname(r.pipe), { recursive: true });
      await r.relay.ensureListening();
      expect(fs.existsSync(r.pipe)).toBe(true);
    });

    it('a repair racing shutdown leaves no socket, and a file someone else put there is never deleted', async () => {
      const r = rig();
      await r.relay.start();
      await fs.promises.unlink(r.pipe);
      const repair = r.relay.ensureListening();
      r.relay.stop();
      await repair;
      expect(fs.existsSync(r.pipe)).toBe(false);
      expect((r.relay as any).server).toBeNull();

      const other = rig();
      await other.relay.start();
      await fs.promises.unlink(other.pipe);
      await fs.promises.writeFile(other.pipe, 'someone else');
      await other.relay.ensureListening();
      expect(await fs.promises.readFile(other.pipe, 'utf8')).toBe('someone else');
    });
  });
});
