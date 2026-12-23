// The app's side of the installer launch check (scripts/smoke-test.js): under YOUCODED_SMOKE_TEST=1
// it prints ONE line saying whether the React root actually rendered. Do not rely on ordinary log
// lines for this: they move, and print even with a blank window.
import type { WebContents } from 'electron';

export const SMOKE_READY = '[smoke] ready';
export const SMOKE_BLANK = '[smoke] failed: blank window';

const POLL_MS = 500;
const GIVE_UP_MS = 20_000; // under the check's own 30s timeout

export function isSmokeTest(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.YOUCODED_SMOKE_TEST === '1';
}

export function reportWhenRendered(
  wc: WebContents,
  print: (line: string) => void = (l) => console.log(l),
): void {
  const started = Date.now();
  const tick = async () => {
    let mounted = false;
    try {
      mounted = await wc.executeJavaScript(
        "(document.getElementById('root')?.childElementCount ?? 0) > 0",
      );
    } catch { /* window navigating or gone — treat as not yet mounted */ }
    if (mounted) return print(SMOKE_READY);
    if (Date.now() - started >= GIVE_UP_MS) return print(SMOKE_BLANK);
    setTimeout(() => { void tick(); }, POLL_MS);
  };
  wc.once('did-finish-load', () => { void tick(); });
}
