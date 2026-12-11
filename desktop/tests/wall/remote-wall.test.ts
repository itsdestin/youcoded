// Task 20: how a phone's browser and the Android app turn the host's answer into a frame address, and where the wall is switched off.
import { describe, it, expect, vi } from 'vitest';
import { applyWallState, wallHostBase, withWallForThisScreen, makeRemoteWallBridge, type WallHostEnv } from '../../src/renderer/remote-wall';
import { REMOTE_SCREEN_CAPABILITIES } from '../../src/shared/capabilities';

const browser: WallHostEnv = { androidLocal: false, androidApp: false, protocol: 'http:', hostname: 'box.tail1.ts.net' };
const androidLocal: WallHostEnv = { androidLocal: true, androidApp: true, protocol: 'https:', hostname: 'appassets.androidplatform.net' };
const androidPaired: WallHostEnv = { androidLocal: false, androidApp: true, protocol: 'https:', hostname: 'appassets.androidplatform.net' };
const caps = { ...REMOTE_SCREEN_CAPABILITIES, wall: true };

describe('where a screen can reach the wall', () => {
  it('browser: the host name it was served from; Android own backend: the phone\'s loopback', () => {
    expect(wallHostBase(browser)).toBe('http://box.tail1.ts.net');
    expect(wallHostBase(androidLocal)).toBe('http://127.0.0.1');
  });
  it('not the Android app paired to a computer, not an https page: the host\'s wall: true is turned off there', () => {
    expect(wallHostBase(androidPaired)).toBeNull();
    expect(withWallForThisScreen(caps, androidPaired).wall).toBe(false);
    expect(withWallForThisScreen(caps, { ...browser, protocol: 'https:' }).wall).toBe(false);
    expect(withWallForThisScreen(caps, browser).wall).toBe(true);
    expect(withWallForThisScreen({ ...caps, wall: false }, browser).wall).toBe(false);
  });
});

describe('the bridge', () => {
  const token = 'a'.repeat(32);
  it('composes host + wall port + path, and refuses anything of another shape', async () => {
    const ok = makeRemoteWallBridge(async () => ({ ok: true, token, url: `/w/${token}`, port: 10900 }), () => browser);
    expect(await ok.open('page', 'x')).toEqual({ ok: true, token, url: `http://box.tail1.ts.net:10900/w/${token}` });
    for (const bad of [{ port: 0 }, { port: 70000 }, { port: 1.5 }, { url: 'http://evil.example/w/' + token }, { url: `/w/${token}/x` }, { url: '//evil.example/w/' + token }]) {
      const b = makeRemoteWallBridge(async () => ({ ok: true, token, url: `/w/${token}`, port: 10900, ...bad }), () => browser);
      expect(await b.open('page', 'x')).toMatchObject({ ok: false, code: 'WALL_UNAVAILABLE' });
    }
  });
  it('never asks the host where no wall can be reached; passes the host\'s own refusal through', async () => {
    const invoke = vi.fn(async () => ({ ok: false, code: 'TOO_BIG', message: 'This page is too large to open.' }));
    expect(await makeRemoteWallBridge(invoke, () => androidPaired).open('page', 'x')).toMatchObject({ code: 'WALL_UNAVAILABLE' });
    expect(invoke).not.toHaveBeenCalled();
    expect(await makeRemoteWallBridge(invoke, () => browser).open('page', 'x')).toMatchObject({ ok: false, code: 'TOO_BIG' });
  });
});

describe('review 3 #9: a later wall:state announcement updates what the screen believes', () => {
  const browser: WallHostEnv = { androidLocal: false, androidApp: false, protocol: 'http:', hostname: 'box.ts.net' };
  it('turns the wall on when the host says it came up, off when it says it is gone, and never past what this screen can use', () => {
    const bridge: any = { capabilities: { wall: false, other: 1 } };
    applyWallState(bridge, true, browser);
    expect(bridge.capabilities).toMatchObject({ wall: true, other: 1 });
    applyWallState(bridge, false, browser);
    expect(bridge.capabilities.wall).toBe(false);
    applyWallState(bridge, true, { ...browser, protocol: 'https:' });
    expect(bridge.capabilities.wall).toBe(false);
  });
  it('ignores anything that is not a plain true or false, and a missing bridge', () => {
    const bridge: any = { capabilities: { wall: false } };
    applyWallState(bridge, 'yes', browser); applyWallState(bridge, undefined, browser); applyWallState(undefined, true, browser);
    expect(bridge.capabilities.wall).toBe(false);
  });
});
