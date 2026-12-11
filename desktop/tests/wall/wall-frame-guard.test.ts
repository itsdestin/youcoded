// Task 18: the guard that keeps a walled frame on its own document.
import { describe, it, expect } from 'vitest';
import { blocksWallFrameNavigation } from '../../src/main/wall/wall-frame-guard';
import { blocksPageFrameNavigation } from '../../src/main/pages/page-frame-guard';
import { blocksPreviewFrameNavigation } from '../../src/main/preview-frame-guard';

const frame = (id: number, url = '', parent: any = null): any => ({ frameTreeNodeId: id, url, name: '', parent });
const top = frame(1, 'file:///app/index.html');
const nav = (url: string, f: any, extra: any = {}) => ({ url, isMainFrame: false, frame: f, ...extra });
const A = 'ycwall://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/', B = 'ycwall://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/';

describe('wall frame guard', () => {
  it('lets a frame load its wall address the first time, and a reload of the same address', () => {
    const known = new Set<number>();
    expect(blocksWallFrameNavigation(nav(A, frame(5, '', top)), known)).toBe(false);
    expect(blocksWallFrameNavigation(nav(A, frame(5, A, top)), known)).toBe(false);
  });
  it('blocks a walled frame from going to a web address, a file, data:, javascript:, blank, or another wall address', () => {
    const known = new Set<number>();
    blocksWallFrameNavigation(nav(A, frame(5, '', top)), known);
    for (const u of ['https://example.com/?x=1', 'http://127.0.0.1:1/', 'file:///etc/passwd', 'data:text/html,hi', 'javascript:alert(1)', 'about:blank', B, 'blob:null/1', 'office://tok/']) {
      expect(blocksWallFrameNavigation(nav(u, frame(5, A, top)), known), u).toBe(true);
    }
  });
  it('remembers the frame by id, so it cannot step out through an in-between page', () => {
    const known = new Set<number>();
    blocksWallFrameNavigation(nav(A, frame(5, '', top)), known);
    expect(blocksWallFrameNavigation(nav('https://x.example/', frame(5, 'about:blank', top)), known)).toBe(true);
  });
  it('leaves other frames and nested frames alone (an embedded player is the document\'s business)', () => {
    const known = new Set<number>();
    expect(blocksWallFrameNavigation(nav('https://example.com/', frame(9, '', top)), known)).toBe(false);
    blocksWallFrameNavigation(nav(A, frame(5, '', top)), known);
    expect(blocksWallFrameNavigation(nav('https://player.example/embed', frame(6, '', frame(5, A, top))), known)).toBe(false);
  });
  it('cancels a top-window navigation started by a walled frame, and not one started by the app', () => {
    const known = new Set<number>();
    blocksWallFrameNavigation(nav(A, frame(5, '', top)), known);
    const wallFrame = frame(5, A, top);
    expect(blocksWallFrameNavigation({ url: 'https://evil.example/', isMainFrame: true, frame: top, initiator: wallFrame }, known)).toBe(true);
    expect(blocksWallFrameNavigation({ url: 'file:///app/index.html', isMainFrame: true, frame: top, initiator: top }, known)).toBe(false);
  });
  it('a destroyed frame (throws on access) is treated as unknown, not as a crash', () => {
    const dead: any = { get frameTreeNodeId() { throw new Error('gone'); }, get url() { throw new Error('gone'); }, get parent() { throw new Error('gone'); } };
    expect(blocksWallFrameNavigation(nav('https://x/', dead), new Set())).toBe(false);
  });
});

describe('the older guards still stand beside it', () => {
  it('the page guard now lets a page frame load a wall address, and still blocks every web address', () => {
    const known = new Set<number>();
    const f: any = { url: '', name: 'youcoded-page', frameTreeNodeId: 5, parent: { url: '', name: '', frameTreeNodeId: 1, parent: null } };
    expect(blocksPageFrameNavigation({ url: A, isMainFrame: false, frame: f }, known)).toBe(false);
    expect(blocksPageFrameNavigation({ url: 'https://x.example/', isMainFrame: false, frame: f }, known)).toBe(true);
  });
  it('the preview guard ignores wall addresses (they are not a scheme that leaves) and still blocks web addresses', () => {
    const f: any = { frameTreeNodeId: 5, parent: { frameTreeNodeId: 1, parent: null } };
    expect(blocksPreviewFrameNavigation({ url: A, isMainFrame: false, frame: f }, 1, '')).toBe(false);
    expect(blocksPreviewFrameNavigation({ url: 'https://x.example/', isMainFrame: false, frame: f }, 1, '')).toBe(true);
  });
});
