// `YouCoded --super-host <command>`: the app's own binary as the super-host's command line (bootstrap.ts requires this INSTEAD of main.ts when the flag is present).
// WHY a child: the command line is plain Node (no window, no app wiring), and the app's binary can run as plain Node only when started with ELECTRON_RUN_AS_NODE, which has to
// be set BEFORE it starts. So this normal-mode start does one thing: runs the same binary as Node on the launcher, hands it this terminal, and exits with its exit code.
// WHY it WAITS right here, blocking (VM test, no monitor): once this file returns, Electron goes on to open the display, finds none, prints "Missing X server" and exits 1,
// taking the terminal back while the command is still asking for the pairing code. Nothing else can run in this process anyway, so blocking it costs nothing.
// It works from an AppImage too (the AppImage's runtime sets APPIMAGE, which setup reads to know which file to copy).
import { spawnSync } from 'child_process';
import path from 'path';

const at = process.argv.indexOf('--super-host');
const args = at >= 0 ? process.argv.slice(at + 1).filter((a) => a !== '--no-sandbox') : [];
// Ctrl+C reaches the child directly (same terminal); it does its own tidying and this process then reports its code.
// WHY the empty handlers (VM test): without them Ctrl+C or a closed terminal ended THIS process at once, and on an AppImage that takes the program's files away
// from the child, which died halfway through switching things back off. A handler replaces "die"; the child, a new program, still gets the signal as usual.
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => undefined);
const r = spawnSync(process.execPath, [path.join(__dirname, 'superhost-main.js'), ...args], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
process.exit(r.status ?? (r.signal ? 130 : 1));
