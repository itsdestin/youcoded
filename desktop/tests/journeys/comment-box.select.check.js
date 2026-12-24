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
  // WHY click into the file and wait for the file list to close (2026-12-19): opened from the Files list (the markdown
  // journey), the list stays beside the file until the person first clicks or scrolls in it (SessionDrawer.tsx,
  // "Collapse the list once the user actually engages"). Our own scroll below did that, so the list closed,
  // the file widened from 270 to 480 px, its text re-wrapped, and its scroll position snapped back to the top — a
  // scroll of the box holding the selected words, which (rightly) closes the menu. Under a load of 168 that late
  // re-wrap landed after the menu opened, and step 3 found no "Add comment". Reproduced 5 of 5 by delaying the
  // collapse 600 ms. A person clicks into the file first too; waiting on the list itself, not on a timer, holds at
  // any speed.
  const body = v.closest('.drawer-body');
  if (body?.hasAttribute('data-list-open')) {
    v.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    v.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    for (let j = 0; j < 200 && body.hasAttribute('data-list-open'); j++) await wait(25);
    if (body.hasAttribute('data-list-open')) return { ok: false, why: 'the file list beside the file stayed open after clicking into the file' };
  }
  // Let the file's saved comments load and their highlights be drawn first: redrawing them changes the selection,
  // which (rightly) closes the menu.
  await wait(800);
  const trial = (window.__cbTrial = (window.__cbTrial ?? -1) + 1);
  // WHY the selection is retried (final review, 2026-12-07): under a machine load near 90 the journey failed here once
  // with "the menu never opened", on this branch's full run and never when run alone (quiet, 3 of 3 on the branch and on
  // master). A late redraw of the file (its saved comments' highlights, the font finishing) can replace the selection
  // after it was made, and the one-shot selection then had nothing to open the menu from. Selecting again is exactly
  // what a person does; the menu check still fails the journey if it never opens within the whole budget.
  const pick = () => {
    const tw = document.createTreeWalker(v, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.data.trim().length > 20 && !n.parentElement.closest('mark') ? 1 : 3),
    });
    const nodes = [];
    for (let n; (n = tw.nextNode());) nodes.push(n);
    // Lines further down on each run, so the second comment is not on top of the first.
    return nodes[Math.min(nodes.length - 1, 2 + trial * 4)];
  };
  const selectAndRelease = async () => {
    const node = pick();
    if (!node) return false;
    // Not scrollIntoView: it also nudges the app's own clipped column, and the menu rightly closes when that settles back.
    let scroller = node.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) return false;
    const line = node.parentElement.getBoundingClientRect(), seen = scroller.getBoundingClientRect();
    scroller.scrollTop += (line.top + line.bottom - seen.top - seen.bottom) / 2;
    await wait(250);
    const r = document.createRange();
    r.selectNodeContents(node);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    window.__cbText = node.data;
    node.parentElement.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    node.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    return true;
  };
  // WHY up to 3 s per try: on a heavily loaded machine the menu took up to ~1 s just to draw (2026-11-27). The selection and
  // release are sent in the same instant on purpose: the browser's "selection changed" notice for it then lands
  // after the menu is up, which used to close it (ReadingHighlights.tsx, onSelChange).
  for (let attempt = 0; attempt < 4 && !document.querySelector('[role=menu]'); attempt++) {
    if (!(await selectAndRelease())) return { ok: false, why: 'no line of text long enough to select' };
    for (let j = 0; j < 120 && !document.querySelector('[role=menu]'); j++) await wait(25);
  }
  if (!document.querySelector('[role=menu]')) return { ok: false, why: 'the menu never opened on the selection' };
  // WHY scroll the chat here (2026-11-27): the chat beside the file scrolls by itself — a streaming reply, or its
  // text re-wrapping when the app's font finishes loading — and that used to close this menu (it had no anchor, so ANY
  // scroll on the page closed it). On a busy machine the font swap landed after the menu opened and the next step
  // found no "Add comment". Doing it on purpose makes that case run every time instead of by luck.
  // The scroll must really happen, or this step proves nothing: up if there is room above, else down.
  const chat = document.querySelector('.chat-scroll');
  if (!chat) return { ok: false, why: 'no chat beside the file to scroll (this journey needs the chat/files screen)' };
  const before = chat.scrollTop;
  chat.scrollTop = before >= 40 ? before - 40 : before + 40;
  if (Math.abs(chat.scrollTop - before) < 1) return { ok: false, why: `the chat beside the file could not be scrolled (scrollTop ${before}, height ${chat.scrollHeight}/${chat.clientHeight})` };
  await wait(150);
  if (!document.querySelector('[role=menu]')) return { ok: false, why: 'the chat beside the file scrolled and the menu closed' };
  return { ok: true };
})()
