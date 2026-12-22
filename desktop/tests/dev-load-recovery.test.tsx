// @vitest-environment jsdom
/**
 * Pins the blank-mount watchdog's probe (dev-mount-probe.ts) against the REAL index.html, which paints a boot
 * skeleton INSIDE `#root`: a probe counting `#root` children would report "mounted" when React never ran, and
 * the window would sit on the spinner (aborted module fetches fire neither did-fail-load nor
 * render-process-gone). The first assertion guards any future pre-React content inside `#root`.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { MOUNT_PROBE_JS } from '../src/main/dev-mount-probe';

const INDEX_HTML = path.resolve(__dirname, '../src/renderer/index.html');

/** Evaluate the probe the same way `executeJavaScript` does: as an expression. */
function runProbe(): boolean {
  // eslint-disable-next-line no-new-func
  return !!new Function(`return (${MOUNT_PROBE_JS});`)();
}

/** Loads the real index.html <body> so the probe sees the actual pre-React DOM. */
function loadRealIndexHtmlBody(): void {
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html);
  if (!body) throw new Error(`no <body> found in ${INDEX_HTML}`);
  // Strip the module script tag — jsdom must not try to fetch ./index.tsx.
  document.body.innerHTML = body[1].replace(/<script[\s\S]*?<\/script>/gi, '');
}

describe('dev-load-recovery blank-mount probe', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('reports NOT mounted for index.html as served (boot skeleton is not a mount)', () => {
    loadRealIndexHtmlBody();

    // Sanity: we really did load the pre-React document, skeleton included.
    const root = document.getElementById('root');
    expect(root, 'index.html must contain #root').not.toBeNull();
    expect(
      root!.childElementCount,
      'index.html paints pre-React content inside #root — that is the whole trap',
    ).toBeGreaterThan(0);

    expect(runProbe()).toBe(false);
  });

  it('reports mounted after React commits — even when the tree renders null', () => {
    loadRealIndexHtmlBody();
    const root = document.getElementById('root')!;

    // Renders null on purpose: buddy windows can commit an empty tree, and a child-count probe would reload
    // them forever.
    act(() => {
      createRoot(root).render(React.createElement(() => null));
    });

    expect(runProbe()).toBe(true);
  });

  // "main.ts uses the shared probe" is the ast-grep rule main-uses-shared-mount-probe.
});
