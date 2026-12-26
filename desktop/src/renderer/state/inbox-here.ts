// Tells the computer the person is using this screen, so it knows when they have been away (inbox:here).
const EVERY_MS = 60_000;

export function hereReporter(send: () => Promise<boolean> | undefined, now: () => number = Date.now) {
  let last = -Infinity;
  const again = () => { last = -Infinity; };
  return (event: { isTrusted: boolean }): void => {
    // A script's own events are not a person.
    if (!event.isTrusted || now() - last < EVERY_MS) return;
    const sending = send();
    if (!sending) return;
    last = now();
    // Not noted (still starting, or no connection): the next input tries again.
    sending.then((noted) => { if (!noted) again(); }, again);
  };
}

/** Once per window. `window.claude` is read at each input: a browser gets it only after signing in. */
export function reportHere(): void {
  const report = hereReporter(() => window.claude?.inbox?.here?.());
  for (const type of ['pointerdown', 'keydown', 'wheel']) window.addEventListener(type, report, { capture: true, passive: true });
}
