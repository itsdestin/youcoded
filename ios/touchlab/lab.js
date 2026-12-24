// Reports what the page sees to the bench's server; the test reads it back to aim its finger and to check results.
(() => {
  const events = [], params = new URLSearchParams(location.search);
  const note = (s) => { events.push(Math.round(performance.now()) + ' ' + s); if (events.length > 60) events.shift(); };
  for (const n of ['touchstart', 'touchend', 'touchcancel', 'contextmenu', 'mousedown', 'click', 'copy', 'resize', 'error'])
    window.addEventListener(n, (e) => { const t = e.changedTouches?.[0] ?? e; note(n + ' ' + (e.target?.tagName ?? '') + ' ' + Math.round(t.clientX) + ',' + Math.round(t.clientY) + (e.message ?? '')); if (n === 'touchstart') last = [t.clientX, t.clientY]; }, { capture: true, passive: true });
  let last = null, copied = null;
  // The test's first tap only finds out where the page starts on screen; it must press nothing.
  let aimed = false;
  // The press follows the finger by over a second on a busy Mac, so it is waited for.
  const drop = (e) => { if (aimed) return; e.preventDefault(); e.stopImmediatePropagation(); if (e.type === 'click') aimed = true; };
  window.addEventListener('touchend', () => setTimeout(() => { aimed = true; }, 4000), { once: true, capture: true });
  window.addEventListener('mousedown', drop, true); window.addEventListener('mouseup', drop, true); window.addEventListener('click', drop, true);
  const exec = document.execCommand.bind(document);
  document.execCommand = (c, ...a) => { if (c === 'copy') copied = document.activeElement?.value ?? null; return exec(c, ...a); };
  if (navigator.clipboard?.writeText) { const w = navigator.clipboard.writeText.bind(navigator.clipboard); navigator.clipboard.writeText = (t) => { copied = t; return w(t); }; }
  document.addEventListener('selectionchange', () => note('selection ' + JSON.stringify(String(getSelection()).slice(0, 40))));
  const box = (r) => [r.left, r.top, r.right, r.bottom].map((n) => Math.round(n));
  const WORDS = ['Appearance', 'latency', 'findings', 'settings', 'asked'];
  // The words that are blue on screen, whatever the app believes it selected.
  function covered() {
    const marks = [...document.querySelectorAll('[data-touch-selection] > div')].map((e) => e.getBoundingClientRect());
    if (!marks.length) return '';
    const out = [];
    const walk = document.createTreeWalker(document.querySelector('.chat-scroll'), NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) for (const m of walk.currentNode.data.matchAll(/\S+/g)) {
      const r = document.createRange(); r.setStart(walk.currentNode, m.index); r.setEnd(walk.currentNode, m.index + m[0].length);
      const b = r.getBoundingClientRect(), x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2;
      if (b.height && marks.some((k) => x >= k.left && x <= k.right && y >= k.top && y <= k.bottom)) out.push(m[0]);
    }
    return out.join(' ').slice(0, 300);
  }
  function words() {
    const out = {};
    for (const root of document.querySelectorAll('.chat-scroll')) {
      const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) for (const w of WORDS) {
        const i = walk.currentNode.data.indexOf(w);
        if (i < 0) continue;
        const r = document.createRange(); r.setStart(walk.currentNode, i); r.setEnd(walk.currentNode, i + w.length);
        const b = r.getBoundingClientRect();
        if (b.height && b.top > 60 && b.bottom < innerHeight - 140) out[w] = box(b);
      }
    }
    return out;
  }
  // ?open: gets to the Office file in its editor, one press per beat.
  if (params.has('open')) {
    aimed = true;
    let beat = 0;
    const press = (sel, text) => { const e = [...document.querySelectorAll(sel)].reverse().find((x) => x.textContent.trim().startsWith(text) && x.getBoundingClientRect().height); e?.click(); return !!e; };
    const steps = [
      () => press('button, [role=button]', 'fix chat scroll stick'),
      () => press('button, [role=button]', 'Projects'),
      () => { const f = [...document.querySelectorAll('input')].find((x) => /^Search files/.test(x.placeholder)); if (!f) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(f, 'Garden'); f.dispatchEvent(new Event('input', { bubbles: true })); return true; },
      () => { const e = [...document.querySelectorAll('button, [role=button], [data-artifact-id], div')].filter((x) => /Garden [a-z]+\.(docx|xlsx|pptx)/.test(x.textContent) && x.getBoundingClientRect().height).pop(); e?.click(); return !!e; },
      () => press('button', 'Edit'),
    ];
    const go = setInterval(() => { if (steps[beat]?.()) { beat++; note('opened step ' + beat); } if (beat >= steps.length) clearInterval(go); }, 1500);
  }
  setInterval(() => {
    const frame = document.querySelector('iframe[title]'), menu = document.querySelector('[role=menu]');
    const state = { buttons: params.has('open') ? Object.fromEntries([...document.querySelectorAll('button')].map((e) => [e.getAttribute('aria-label') ?? e.textContent.trim(), box(e.getBoundingClientRect())]).filter(([n, b]) => n && b[3] > b[1])) : undefined,
      view: [visualViewport.width, visualViewport.height, visualViewport.offsetTop, scrollY].map(Math.round), frame: frame && box(frame.getBoundingClientRect()), last, copied, own: 'ownSelection' in document.documentElement.dataset, sel: covered(), words: words(),
      inner: [innerWidth, innerHeight], scroll: document.querySelector('.chat-scroll')?.scrollTop ?? null,
      menu: menu && box(menu.getBoundingClientRect()), items: [...document.querySelectorAll('[role=menuitem]')].map((e) => [e.textContent, box(e.getBoundingClientRect())]),
      handles: Object.fromEntries([...document.querySelectorAll('[data-selection-handle]')].map((e) => [e.dataset.selectionHandle, [getComputedStyle(e).visibility, ...box(e.firstElementChild.getBoundingClientRect())]])), chat: document.querySelector('.chat-scroll') !== null, body: document.body?.innerText.slice(0, 120), events };
    fetch('/__state?who=' + params.get('who') + '&d=' + encodeURIComponent(JSON.stringify(state))).catch(() => {});
  }, 300);
})();
