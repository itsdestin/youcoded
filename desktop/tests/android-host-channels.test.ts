// What the shared page asks the Android app itself (invokeAndroidHost in remote-shim.ts) and what
// HostJsBridge.kt answers must be the same list: everything else goes to the desktop backend on the phone,
// and a type on one side only is a button that waits two minutes and fails.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const repo = path.join(__dirname, '..', '..');
const shim = fs.readFileSync(path.join(repo, 'desktop/src/renderer/remote-shim.ts'), 'utf8');
const kotlin = fs.readFileSync(path.join(repo, 'app/src/main/kotlin/com/youcoded/app/bridge/HostJsBridge.kt'), 'utf8');

// The page's own helpers (android-local-bridge.ts) ask the app too, so scan them with the shim.
const bridge = fs.readFileSync(path.join(repo, 'desktop/src/renderer/android-local-bridge.ts'), 'utf8');
// read-aloud/device-voice.ts holds read aloud's host calls (the app's own speech engine: speech:status / speech:speak / speech:stop), shared by the Android and iOS apps.
const ttsBridge = fs.readFileSync(path.join(repo, 'desktop/src/renderer/components/read-aloud/device-voice.ts'), 'utf8');
// recording/mic.ts asks for the microphone permission before a recording (card 267 task 10).
const recMic = fs.readFileSync(path.join(repo, 'desktop/src/renderer/recording/mic.ts'), 'utf8');
const fromShim = new Set([...(shim + bridge + ttsBridge + recMic).matchAll(/invokeAndroidHost\('([^']+)'/g)].map((m) => m[1]));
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
  // A push from the app is handed to whoever subscribed to its type (installShim), so handled means subscribed.
  const page = shim + bridge + fs.readFileSync(path.join(repo, 'desktop/src/renderer/remote-tts-bridge.ts'), 'utf8');
  const handledByPage = (type: string) => page.includes(`case '${type}'`) || page.includes(`type === '${type}'`)
    || new RegExp(`(?:addListener|subscribe(?:<[^(]*>)?)\\(\\s*'${type}'`).test(page);

  it('finds the pushes (the scan itself works), including the hardware back button', () => {
    expect(pushed.size).toBeGreaterThan(1);
    expect(pushed.has('system:back')).toBe(true);
  });

  it('each pushed type has a handler in the page bridge', () => {
    expect([...pushed].filter((t) => !handledByPage(t))).toEqual([]);
  });
});
