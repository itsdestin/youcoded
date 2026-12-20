// The one name the box's two host-side halves share (register.ts opens it, node-pty-box.ts tells sessions about it).
// A file of its own because node-pty-box.ts runs only inside a session thread (it reads the thread's start data).

/** The socket file, inside the box, that the app's hook scripts connect to there (bridge.ts `tunnel`). */
export const BOX_HOOK_SOCKET = '/tmp/youcoded-hooks.sock';
/** The socket file, inside the box, that the box's "open this web page" program hands addresses to (page/host-worker.mjs writes that program). */
export const BOX_OPEN_SOCKET = '/tmp/youcoded-open.sock';
/** The program Claude Code is told to use as its browser (BROWSER), inside the box. */
export const BOX_OPENER = '/home/user/.local/bin/yc-open';
