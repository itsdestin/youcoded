// Linux: a chat's program and the assistant's commands each get their own systemd scope, so running out of
// memory stops that one and not the whole app (card #286). No limits are set, so this alone does not stop a
// runaway from freezing the computer.
import { execFile } from 'child_process';
import path from 'path';

const SYSTEMD_RUN = '/usr/bin/systemd-run';
// --expand-environment=no: systemd-run would otherwise rewrite ${VAR} and $$ inside the command.
// OOMPolicy=continue: one killed command must not take the rest of its chat with it.
// --description: without it systemd writes the whole command line (which may hold a key) into the system journal.
const PREFIX = ['--user', '--scope', '--quiet', '--collect', '--expand-environment=no', '--description=YouCoded command', '-p', 'OOMPolicy=continue', '--'];

let available = false;

/** Once at launch: use scopes only if this computer can actually start one with these options. */
export function probeOwnScope(): Promise<void> {
  if (process.platform !== 'linux') return Promise.resolve();
  return new Promise((resolve) => {
    execFile(SYSTEMD_RUN, [...PREFIX, '/usr/bin/true'], { timeout: 5_000 }, (err) => { available = !err; resolve(); });
  });
}

/** For the terminal worker, which is plain JavaScript and adds the program itself. */
export function ownScopePrefix(): string[] | undefined {
  return available ? [SYSTEMD_RUN, ...PREFIX] : undefined;
}

/** The command to spawn so that `cmd` runs in its own scope, or `cmd` unchanged where that is not possible. */
export function inOwnScope(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): [string, string[]] {
  // XDG_RUNTIME_DIR is how systemd-run finds the user's session; a command without it would fail to start.
  if (!available || !env.XDG_RUNTIME_DIR || !path.isAbsolute(cmd)) return [cmd, args];
  return [SYSTEMD_RUN, [...PREFIX, cmd, ...args]];
}
