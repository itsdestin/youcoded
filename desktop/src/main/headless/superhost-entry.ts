// `YouCoded --super-host <command>`: the app's own binary as the super-host's command line (bootstrap.ts requires this INSTEAD of main.ts when the flag is present).
// WHY a child: the command line is plain Node (no window, no app wiring), and the app's binary can run as plain Node only when started with ELECTRON_RUN_AS_NODE, which has to
// be set BEFORE it starts. So this normal-mode start does one thing: runs the same binary as Node on the launcher, hands it this terminal, and exits with its exit code.
// It works from an AppImage too (the AppImage's runtime sets APPIMAGE, which setup reads to know which file to copy).
import { spawn } from 'child_process';
import path from 'path';
import { app } from 'electron';

const at = process.argv.indexOf('--super-host');
const args = at >= 0 ? process.argv.slice(at + 1).filter((a) => a !== '--no-sandbox') : [];
const child = spawn(process.execPath, [path.join(__dirname, 'superhost-main.js'), ...args], { stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => app.exit(code ?? 1));
child.on('error', () => app.exit(1));
