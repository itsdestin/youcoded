// python-page.js — the page's half of `python` on an iPhone: starts python-worker.mjs for one job and answers with
// its result. The app calls `window.__ycPython(job)` (RootViewController.swift → handleHostCall "pyRun"), and
// `window.__ycPythonStop(id)` when the command is stopped. Loaded only by the iPhone app's page.
(() => {
  const running = new Map();
  const here = document.currentScript.src;
  window.__ycPython = (job) => new Promise((resolve) => {
    let worker;
    const fail = (why) => resolve({ stdout: '', stderr: btoa(`python: ${why}\n`), exitCode: 1, written: [], removed: [] });
    try { worker = new Worker(new URL('./python-worker.mjs', here), { type: 'module' }); } catch (e) { fail(`could not start: ${e?.message ?? e}`); return; }
    running.set(job.id, () => { worker.terminate(); resolve({ stdout: '', stderr: '', exitCode: 143, written: [], removed: [] }); });
    worker.onmessage = (e) => { running.delete(job.id); worker.terminate(); resolve(e.data); };
    worker.onerror = (e) => { running.delete(job.id); worker.terminate(); fail(`stopped unexpectedly: ${e?.message ?? 'no reason given'}`); };
    worker.postMessage(job);
  });
  window.__ycPythonStop = (id) => { const stop = running.get(id); if (stop) { running.delete(id); stop(); } return true; };
})();
