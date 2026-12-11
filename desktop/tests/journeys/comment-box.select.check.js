(async () => {
  // The first half of the "comment-box-*" journeys (a `check` step; scripts/shoot/driver.mjs). It selects ONE WHOLE
  // line of the open file and releases the mouse so the reading view's own menu opens; the journey then clicks its
  // real "Add comment" and comment-box.measure.check.js checks where the box landed.
  //
  // WHY a whole line: that is the selection the bug always hit (2026-11-22, Destin: "comment boxes sometimes show up
  // in weird places, like the bottom left"). Drawing the new highlight around exactly the selected text, or a Word
  // file redrawing its text, wiped the selection the box was placed from, and it fell back to the document's
  // bottom-left corner: 3 of 3 whole-line selections, 12 of 14 Word-file comments, 19 of 20 second comments.
  // Each journey runs this twice, so the second run is a second comment in the same open file.
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let v = null;
  for (let j = 0; j < 200; j++) {
    v = document.querySelector('[data-artifact-viewer]');
    if (v && !v.hasAttribute('data-doc-loading') && v.innerText.trim().length > 200) break;
    v = null;
    await wait(50);
  }
  if (!v) return { ok: false, why: 'the file never finished opening' };
  // WHY the document must be QUIET before selecting, not a fixed 800 ms (journey failure "the menu never opened on the
  // selection", seen under a loaded machine): the file's saved comments are loaded and their highlights drawn some time
  // after it opens, and every redraw replaces the text nodes and (rightly) clears the selection and closes the menu. How
  // long that takes depends on how busy the machine is, so a fixed wait only works on an idle one. Wait until nothing in the
  // viewer has changed for QUIET_MS (capped, so a document that never settles still fails, with the reason).
  const QUIET_MS = 600;
  const waitQuiet = (cap) => new Promise((resolve) => {
    let timer = null;
    const done = () => { obs.disconnect(); clearTimeout(timer); clearTimeout(capTimer); resolve(); };
    const arm = () => { clearTimeout(timer); timer = setTimeout(done, QUIET_MS); };
    const obs = new MutationObserver(arm);
    obs.observe(v, { childList: true, subtree: true, characterData: true, attributes: true });
    const capTimer = setTimeout(done, cap);
    arm();
  });
  await waitQuiet(15000);
  const trial = (window.__cbTrial = (window.__cbTrial ?? -1) + 1);
  // One attempt: pick the line again from the DOM as it is NOW (a redraw may have replaced the old node), select it
  // whole, release the mouse. Returns whether the reading view's menu opened.
  const attempt = async () => {
    const tw = document.createTreeWalker(v, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.data.trim().length > 20 && !n.parentElement.closest('mark') ? 1 : 3),
    });
    const nodes = [];
    for (let n; (n = tw.nextNode());) nodes.push(n);
    // Lines further down on each run, so the second comment is not on top of the first.
    const node = nodes[Math.min(nodes.length - 1, 2 + trial * 4)];
    if (!node) return 'none';
    node.parentElement.scrollIntoView({ block: 'center' });
    await wait(250);
    const r = document.createRange();
    r.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    window.__cbText = node.data;
    node.parentElement.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    node.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    // Up to 3 s (was 1 s) for the menu, because opening it waits on the app's own next frame.
    const hasItem = () => [...document.querySelectorAll('[role=menu] [role=menuitem]')].some((m) => /add comment/i.test(m.textContent || ''));
    for (let j = 0; j < 120 && !hasItem(); j++) await wait(25);
    if (!hasItem()) return 'closed';
    // WHY (comment-box-word failed once in a full verify run with "Add comment is not on screen", then passed on reruns): the
    // menu was open when this check returned, but the journey's NEXT step (find the menu item) runs a moment later, and on a
    // loaded machine a late redraw of the file (Word files redraw their whole text) can clear the selection and close the
    // menu in that gap. Prove the menu SURVIVES a short quiet spell, with its "Add comment" item, before reporting success;
    // otherwise treat it as closed so the loop selects again. No timeout was raised.
    let calm = true;
    const watch = new MutationObserver(() => { calm = false; });
    watch.observe(v, { childList: true, subtree: true, characterData: true });
    await wait(500);
    watch.disconnect();
    return calm && hasItem() ? 'ok' : 'closed';
  };
  // If the menu did not open, a redraw most likely cleared the selection: let the document settle again and select again.
  for (let k = 0; k < 4; k++) {
    const res = await attempt();
    if (res === 'none') return { ok: false, why: 'no line of text long enough to select' };
    if (res === 'ok') return { ok: true };
    await waitQuiet(10000);
  }
  return { ok: false, why: 'the menu never opened on the selection' };
})()
