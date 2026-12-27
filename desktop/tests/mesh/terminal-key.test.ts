// One key pressed in the terminal of a chat another device watches: a closed list, judged by the running device at the moment the key arrives.
import { afterEach, describe, expect, it } from 'vitest';
import { findChannel } from '../../src/main/ipc/channel-table';
import { bindSessionOps } from '../../src/main/ipc/session';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { checkPeerCall } from '../../src/main/mesh/watch/policy';
import { SessionScreens } from '../../src/main/session-screens';
import { terminalKeyBytes, terminalKeyOf } from '../../src/shared/terminal-keys';
import { terminalDataOfKey } from '../../src/renderer/state/type-into-terminal';
import { terminalInputHold } from '../../src/main/terminal-input-hold';

const RULE = '─'.repeat(60);
const BOX = ['  an earlier reply', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\r\n');
const MODEL_MENU = [RULE, ' Select model', '', ' ❯ 1. Opus', '   2. Sonnet', '', ' Enter to confirm · Esc to exit'].join('\r\n');
const PERMISSION = [RULE, ' Bash command', '   rm -rf build', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', '', ' Esc to cancel'].join('\r\n');
const CLEAR = '\x1b[2J\x1b[H';

function device() {
  const typed: string[] = [];
  const need = { asking: false, started: true, permissionCard: false, working: false, toolRunning: false, holdsMessageBox: false, cards: 0 };
  const screens = new SessionScreens({ records: { screenNeed: () => need } as never, live: { attention() {}, showPrompt() {}, dismissPrompt() {}, inputBlock() {} } as never, isClaude: () => true });
  bindSessionOps({ sessionManager: { getSession: () => ({ provider: 'claude' }), sendInput: (_s: string, t: string) => { typed.push(t); return true; } }, screens } as never);
  const draw = (text: string) => screens.noteOutput('s1', CLEAR + text);
  const press = (key: string) => findChannel('session:terminal-key')!.handler({ sessionId: 's1', key } as never, { door: 'remote', peer: true, deviceId: 'other', runtime: {} } as never) as Promise<{ status: string; reason?: string }>;
  return { typed, need, screens, draw, press };
}
afterEach(() => { bindSessionOps(null); setActiveMeshUi(null); bindMeshHost(null); });

describe('what may be asked', () => {
  it('a key by name or one printable character, and nothing else', () => {
    for (const key of ['escape', 'tab', 'shift-tab', 'enter', 'up', 'page-down', 'ctrl-c', 'y', '2', ' ']) expect(checkPeerCall('session:terminal-key', { key }), key).toEqual({ ok: true, payload: { key } });
    for (const key of ['ls', '\x1b', '\r', '\x03', 'ctrl-1', 'ctrl-cc', '', 'constructor', '\u2028', 7]) expect(checkPeerCall('session:terminal-key', { key }), String(key)).toMatchObject({ ok: false });
    expect(checkPeerCall('session:terminal-key', { key: 'enter', text: 'rm' })).toMatchObject({ ok: false });
    expect(checkPeerCall('session:input', { text: 'x' })).toMatchObject({ ok: false, refusal: 'not-for-peers' });
  });
  it('what a terminal view types has the same name on both sides', () => {
    for (const [data, key] of [['\x1b', 'escape'], ['\r', 'enter'], ['\t', 'tab'], ['\x03', 'ctrl-c'], ['\x1bOA', 'up'], ['\x1b[D', 'left'], ['q', 'q']]) expect(terminalKeyOf(data)).toBe(key);
    expect(terminalKeyOf('pasted words')).toBeNull();
    expect(terminalKeyBytes('up')).toBe('\x1b[A');
  });
});

describe('pasting', () => {
  it('Ctrl+V is not a key that travels, and the view leaves it to the browser', () => {
    expect(terminalKeyBytes('ctrl-v')).toBeNull();
    expect(terminalKeyOf('\x16')).toBeNull();
    expect(checkPeerCall('session:terminal-key', { key: 'ctrl-v' })).toMatchObject({ ok: false });
    expect(terminalDataOfKey({ key: 'v', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, false)).toBeNull();
  });
});

describe('the running device', () => {
  it('a key is refused, not kept for later, while this computer is typing', async () => {
    const d = device(); d.draw(BOX);
    const release = terminalInputHold.begin('s1')!;
    expect(await d.press('escape')).toMatchObject({ status: 'refused', reason: 'busy' });
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(d.typed).toEqual([]);
  });
  it('types the key when the message box or an ordinary menu has the keyboard', async () => {
    const d = device(); d.draw(BOX);
    expect(await d.press('escape')).toEqual({ status: 'done' });
    d.draw(MODEL_MENU);
    for (const k of ['down', 'enter', '2']) expect(await d.press(k)).toEqual({ status: 'done' });
    expect(d.typed).toEqual(['\x1b', '\x1b[B', '\r', '2']);
  });
  it('a character is refused at the message box: words go through the box', async () => {
    const d = device(); d.draw(BOX);
    expect(await d.press('a')).toMatchObject({ status: 'refused', reason: 'not-a-menu' });
    expect(d.typed).toEqual([]);
  });
  it('a question that appears while the key is on its way refuses it, even before anything has read the screen', async () => {
    const d = device(); d.draw(BOX); await d.screens.flush('s1');
    d.draw(PERMISSION); // printed, not yet parsed, and no hook has reported it
    expect(await d.press('enter')).toMatchObject({ status: 'refused', reason: 'question' });
    expect(d.typed).toEqual([]);
  });
  it('every key is refused while a question is open here, whatever the screen shows', async () => {
    const d = device(); d.draw(MODEL_MENU); d.need.permissionCard = true;
    for (const k of ['escape', 'enter', 'ctrl-c', '1']) expect(await d.press(k)).toMatchObject({ reason: 'question' });
    expect(d.typed).toEqual([]);
  });
  it('a chat that starts moving while the key is on its way takes nothing', async () => {
    const d = device(); d.draw(BOX);
    let moving = false;
    bindMeshHost({ chatIdForSession: () => 'claude-code:abc' } as never);
    setActiveMeshUi({ sendHeld: () => (moving ? { why: 'moving', to: 'Desktop' } : null) } as never);
    const out = d.press('enter'); moving = true;
    expect(await out).toMatchObject({ status: 'refused', reason: 'moving' });
    expect(d.typed).toEqual([]);
  });
  it('Ctrl+C twice is two presses, as at this computer', async () => {
    const d = device(); d.draw(BOX);
    await d.press('ctrl-c'); await d.press('ctrl-c');
    expect(d.typed).toEqual(['\x03', '\x03']);
  });
  it('a flood of keys is cut off', async () => {
    const d = device(); d.draw(MODEL_MENU);
    const out = [] as string[];
    for (let i = 0; i < 40; i++) out.push((await d.press('down')).status);
    expect(d.typed.length).toBeLessThanOrEqual(30);
    expect(out.at(-1)).toBe('refused');
  });
});
