// What every window.claude method sends and answers, on the computer (preload) and over the socket (remote-shim).
// WHY: both are built from shared/bridge-methods.ts plus hand-written members, and an installed phone page talks to a
// newer computer, so a changed channel, payload key, timeout or answer shows up as a changed line in the fixture.
import { describe, it, expect, vi } from 'vitest';
import { bootPreload } from './helpers/preload-vm';

type Fn = (...args: any[]) => any;
const callbackArg = () => {};
const ARGS: unknown[][] = [
  [],
  ['s0', 's1', 's2', 's3'],
  [{ sessionId: 's', id: 'i', toEnd: true, raw: true, includeOpen: true, hidden: true }, { raw: true }, 3, true],
];
const ANSWERS = {
  ok: { ok: true, value: 'v' },
  fail: { ok: false, error: 'boom' },
  unsupported: { ok: false, unsupported: true },
};

function methods(o: any, path = ''): [string, Fn][] {
  return Object.keys(o).sort().flatMap((k) => {
    const v = o[k];
    if (typeof v === 'function') return [[path + k, v] as [string, Fn]];
    return v && typeof v === 'object' ? methods(v, `${path}${k}.`) : [];
  });
}
// One line per method; argument sets that behave alike share it. `=` means the host's answer came back unchanged.
function line(name: string, rows: string[]): string[] {
  const by = new Map<string, number[]>();
  rows.forEach((r, i) => by.set(r, [...(by.get(r) ?? []), i]));
  return [...by].map(([r, i]) => `${name}${by.size > 1 ? `#${i.join('')}` : ''} ${r}`);
}
function short(kind: keyof typeof ANSWERS, outcome: string): string {
  if (outcome === json(ANSWERS[kind])) return '=';
  return outcome.replace(/^reject remote-unsupported: .*/, 'reject unsupported');
}
const json = (v: unknown) => (typeof v === 'function' ? 'fn' : JSON.stringify(v, (_k, x) => (typeof x === 'function' ? 'fn' : x === undefined ? '<undefined>' : x)) ?? 'undefined');
const argsFor = (name: string, args: unknown[]) => (/(^|\.)on($|[A-Z.])/.test(name) || name === 'off' ? [name === 'off' ? 'c' : callbackArg, ...args] : args);

// A call that never settles (a picker waiting on a person) is recorded as such.
async function settle(run: () => unknown): Promise<string> {
  try {
    const out = run();
    if (!(out && typeof (out as any).then === 'function')) return json(out);
    let answer = 'pending';
    (out as Promise<unknown>).then((v) => { answer = json(v); }, (e) => { answer = `reject ${e?.message}`; });
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    return answer;
  } catch (e) {
    return `throw ${(e as Error).constructor.name}`;
  }
}

async function recordPreload(): Promise<string[]> {
  const { claude, ipc } = bootPreload();
  const sent: string[] = [];
  let answer: unknown;
  const invoke = (ch: string, ...rest: unknown[]) => { if (rest.at(-1) === undefined) rest.pop(); // invoke(ch) and invoke(ch, undefined) reach a handler alike
    sent.push(`invoke ${ch} ${rest.map(json).join(' ')}`); return Promise.resolve(answer); };
  Object.assign(ipc, { invoke, send: (ch: string, ...rest: unknown[]) => { sent.push(`send ${ch} ${rest.map(json).join(' ')}`); } });
  const lines: string[] = [];
  for (const [name, fn] of methods(claude)) {
    const rows: string[] = [];
    for (const args of ARGS) {
      const outcomes: string[] = [];
      let wire = '';
      for (const [kind, value] of Object.entries(ANSWERS)) {
        answer = value;
        sent.length = 0;
        outcomes.push(short(kind as keyof typeof ANSWERS, await settle(() => fn(...argsFor(name, args)))));
        wire ||= sent.join(' ; ');
      }
      rows.push(`| ${wire} | ${outcomes.join(' | ')}`);
    }
    lines.push(...line(name, rows));
  }
  return lines;
}

// The recorded shim is a browser tab, where Attach opens the page's own file picker and asks the computer for nothing.
// Just enough of a page for that picker, with the person cancelling; only for that call, as zoom reads `document` too.
const PICKER_PAGE = {
  body: { appendChild: () => {} },
  createElement: () => {
    let cancel: Fn = () => {};
    return { style: {}, addEventListener: (type: string, fn: Fn) => { if (type === 'cancel') cancel = fn; }, click: () => queueMicrotask(() => cancel()), remove: () => {} };
  },
};

async function recordShim(): Promise<string[]> {
  const sent: string[] = [];
  let answer: unknown;
  let socket: any;
  class FakeWebSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    onopen: Fn | null = null;
    onmessage: Fn | null = null;
    onclose: Fn | null = null;
    onerror: Fn | null = null;
    constructor() { socket = this; }
    send(data: string) {
      const msg = JSON.parse(data);
      if (['auth', 'client:ready', 'ping', 'remote:timings'].includes(msg.type)) return; // the shim's own traffic
      sent.push(`${msg.type} ${json(msg.payload)}`);
      if (msg.id) queueMicrotask(() => this.receive({ type: `${msg.type}:response`, id: msg.id, payload: answer }));
    }
    close() { this.readyState = 3; }
    receive(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }
  const store: Record<string, string> = {};
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', search: '' });
  vi.stubGlobal('localStorage', { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; }, removeItem: (k: string) => { delete store[k]; } });
  vi.stubGlobal('dispatchEvent', () => true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const realTimeout = globalThis.setTimeout;
  let waits: number[] = [];
  vi.stubGlobal('setTimeout', ((cb: Fn, ms?: number, ...rest: unknown[]) => { if ((ms ?? 0) >= 20_000) waits.push(ms!); return realTimeout(cb, ms, ...rest); }) as typeof setTimeout);
  const shim = await import('../src/renderer/remote-shim');
  const connected = shim.connect('pw', false);
  shim.installShim();
  socket.readyState = 1;
  socket.onopen?.();
  socket.receive({ type: 'auth:ok', token: 'tok', platform: 'browser' });
  await connected;
  const lines: string[] = [];
  for (const [name, fn] of methods((window as any).claude)) {
    const rows: string[] = [];
    if (name === 'dialog.openFile') (globalThis as any).document = PICKER_PAGE;
    for (const args of ARGS) {
      const outcomes: string[] = [];
      let wire = '';
      for (const [kind, value] of Object.entries(ANSWERS)) {
        answer = value;
        sent.length = 0;
        waits = [];
        outcomes.push(short(kind as keyof typeof ANSWERS, await settle(() => fn(...argsFor(name, args)))));
        wire ||= sent.join(' ; ') + (waits.length ? ` wait ${waits.join(',')}` : '');
      }
      rows.push(`| ${wire} | ${outcomes.join(' | ')}`);
    }
    delete (globalThis as any).document;
    lines.push(...line(name, rows));
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  return lines;
}

describe('the bridge wire, method by method', () => {
  it('preload sends and answers as recorded', async () => {
    const lines = await recordPreload();
    expect(lines.length).toBeGreaterThan(500);
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot('fixtures/bridge-wire-preload.txt');
  }, 60_000);

  it('remote-shim sends and answers as recorded', async () => {
    const lines = await recordShim();
    expect(lines.length).toBeGreaterThan(500);
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot('fixtures/bridge-wire-shim.txt');
  }, 60_000);
});
