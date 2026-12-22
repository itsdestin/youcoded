// Every window tells main which session it shows (`session:selected`), cached per window so a phone opens
// on it. Four one-line surfaces the desktop never reads back, so no behaviour test would notice a drop.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { readStripped, assertPatternMatches } from './helpers/guard-scope';
import { bridgeSource } from './helpers/bridge-source';

const src = (...p: string[]) => readStripped(join(__dirname, '..', 'src', ...p));

describe('session:selected, renderer → main', () => {
  it('both IPC maps name the channel', () => {
    const constant = /SESSION_SELECTED:\s*'session:selected'/;
    assertPatternMatches(constant, "SESSION_SELECTED: 'session:selected',", 'the IPC map entry');
    expect(bridgeSource('preload')).toMatch(constant);
    expect(src('shared', 'backend-contract.ts')).toMatch(constant);
  });

  it('App reports every selection change', () => {
    const effect = /useEffect\(\(\) => \{[^{}]*session[^{}]*noteSelected\?\.\(sessionId\)[^{}]*\}, \[sessionId\]\)/;
    assertPatternMatches(effect, "useEffect(() => {\n    (window.claude.session as any).noteSelected?.(sessionId);\n  }, [sessionId])", 'an effect keyed on sessionId');
    expect(src('renderer', 'App.tsx')).toMatch(effect);
  });

  it('preload sends it to main', () => {
    const send = /noteSelected:\s*\([^)]*\)\s*=>\s*ipcRenderer\.send\(IPC\.SESSION_SELECTED/;
    assertPatternMatches(send, 'noteSelected: (sessionId: string | null) =>\n      ipcRenderer.send(IPC.SESSION_SELECTED, sessionId)', 'the preload send');
    expect(bridgeSource('preload')).toMatch(send);
  });

  it('main caches it per window', () => {
    // A desktop-only channel-table entry that takes the calling window's id and is silent for a phone.
    const handler = /IPC\.SESSION_SELECTED,\s*kind:\s*'on',\s*desktopOnly:\s*true[\s\S]{0,400}?setSelectedSession\(\s*ctx\.windowId/;
    assertPatternMatches(handler, "IPC.SESSION_SELECTED, kind: 'on', desktopOnly: true, refusal: { kind: 'silent' },\n handler: ({ sessionId }, ctx) => { ops().windowRegistry?.setSelectedSession(ctx.windowId, x)", 'the cache write');
    expect(src('main', 'ipc', 'session.ts')).toMatch(handler);
  });

  it('the remote shim has the member and sends nothing — a phone has no desktop window to report', () => {
    const noop = /noteSelected:\s*\([^)]*\)\s*=>\s*\{\s*\}/;
    assertPatternMatches(noop, 'noteSelected: (_sessionId: string | null) => {}', 'an empty arrow');
    expect(bridgeSource('shim')).toMatch(noop);
  });
});
