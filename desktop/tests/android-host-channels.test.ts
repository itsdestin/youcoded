// What the shared page asks the Android app itself (invokeAndroidHost in remote-shim.ts) and what the app
// answers (HostJsBridge.kt) must be the same list. WHY (2026-10-14, Android clean rebuild): everything else
// goes to the desktop backend running on the phone, so this short list is the whole Kotlin surface the page
// depends on — a type on one side only is a button that waits two minutes and then fails.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const repo = path.join(__dirname, '..', '..');
const shim = fs.readFileSync(path.join(repo, 'desktop/src/renderer/remote-shim.ts'), 'utf8');
const kotlin = fs.readFileSync(path.join(repo, 'app/src/main/kotlin/com/youcoded/app/bridge/HostJsBridge.kt'), 'utf8');

// The page's own helpers (android-local-bridge.ts) ask the app too, so scan them with the shim.
const bridge = fs.readFileSync(path.join(repo, 'desktop/src/renderer/android-local-bridge.ts'), 'utf8');
const fromShim = new Set([...(shim + bridge).matchAll(/invokeAndroidHost\('([^']+)'/g)].map((m) => m[1]));
const typesBlock = kotlin.slice(kotlin.indexOf('val TYPES = listOf('), kotlin.indexOf(')', kotlin.indexOf('val TYPES = listOf(')));
const declared = new Set([...typesBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const handled = new Set([...kotlin.matchAll(/^\s*"([a-z]+:[a-z-]+)" ->/gm)].map((m) => m[1]));

describe('the Android app answers exactly what the page asks it', () => {
  it('finds both lists (the scan itself works)', () => {
    expect(fromShim.size).toBeGreaterThan(5);
    expect(declared.size).toBeGreaterThan(5);
  });

  it('every type the page sends to the app is one the app answers', () => {
    expect([...fromShim].filter((t) => !handled.has(t))).toEqual([]);
  });

  it('every type the app answers is declared, and every declared type is answered', () => {
    expect([...handled].sort()).toEqual([...declared].sort());
  });

  it('the app answers nothing the page never sends', () => {
    expect([...declared].filter((t) => !fromShim.has(t))).toEqual([]);
  });
});

// The other direction: what the app pushes INTO the page. WHY: the checks above only cover what the page asks the app;
// a push the app sends and the page ignores (the hardware back button, the open-session nudge) fails silently.
describe('everything the Android app pushes to the page is something the page handles', () => {
  const pushed = new Set([...kotlin.matchAll(/\bpush\("([^"]+)"/g)].map((m) => m[1]));
  const handledByPage = (type: string) => (shim + bridge).includes(`case '${type}'`) || (shim + bridge).includes(`type === '${type}'`);

  it('finds the pushes (the scan itself works), including the hardware back button', () => {
    expect(pushed.size).toBeGreaterThan(1);
    expect(pushed.has('system:back')).toBe(true);
  });

  it('each pushed type has a handler in the page bridge', () => {
    expect([...pushed].filter((t) => !handledByPage(t))).toEqual([]);
  });
});
