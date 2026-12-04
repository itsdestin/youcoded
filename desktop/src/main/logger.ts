import fs from 'fs';
import path from 'path';
import os from 'os';

const MAX_LINES = 500;

/** Is `p` inside the operating system's temp folder? (a plain string comparison: this file is loaded by the app's main process, where a file-system call is a blocking call on the allowlist; if a symlink makes the two spellings differ, a test run is merely sent to the temp file, which is harmless) */
function underTmp(p: string): boolean {
	const t = path.resolve(os.tmpdir()); const r = path.resolve(p);
	return r === t || r.startsWith(t + path.sep);
}

/**
 * Where the log goes. WHY it is looked up at every call and is test-aware (coordinator, review 10, item 0): this file is the live app's own
 * log (`~/.claude/desktop.log`), and mesh test runs under a config that did not move HOME (every reviewer's, and some of the builder's scratch
 * configs) appended 3,327 warning lines to it from 2026-11-27 on. A test run can never be allowed to touch it whatever its caller's config says:
 * vitest sets VITEST in every worker, and when it is set and the home folder is not inside the temp folder, the line goes to a throwaway file
 * in the temp folder instead. A real run of the app (no VITEST) is unchanged. Pinned by tests/mesh/home-guard.test.ts.
 */
export function logFilePath(): string {
	const home = os.homedir();
	if (process.env.VITEST && process.env.NODE_ENV === 'test' && !underTmp(home)) return path.join(os.tmpdir(), `youcoded-test-desktop-log.log`);
	return path.join(home, '.claude', 'desktop.log');
}

type LogLevel = 'INFO' | 'WARN' | 'ERROR';

export function log(
	level: LogLevel,
	component: string,
	msg: string,
	extra?: Record<string, unknown>
): void {
	const entry = {
		ts: new Date().toISOString(),
		level,
		component,
		msg,
		pid: process.pid,
		...extra,
	};
	// 0600 on creation (security hardening 2026-10-30): the log holds file paths, session ids and
	// error text, and feeds bug reports; other accounts on the computer have no business reading it.
	fs.promises.appendFile(logFilePath(), JSON.stringify(entry) + '\n', { mode: 0o600 }).catch(() => {});
}

export async function rotateLog(): Promise<void> {
	// An existing log made by an older build is 0644: tighten it once per launch.
	if (process.platform !== 'win32') await fs.promises.chmod(logFilePath(), 0o600).catch(() => {});
	try {
		const content = await fs.promises.readFile(logFilePath(), 'utf8');
		const lines = content.split('\n');
		if (lines.length > MAX_LINES * 2) {
			const trimmed = lines.slice(-MAX_LINES).join('\n');
			const tmp = logFilePath() + '.tmp.' + process.pid;
			await fs.promises.writeFile(tmp, trimmed, { mode: 0o600 });
			await fs.promises.rename(tmp, logFilePath());
		}
	} catch {
		// File doesn't exist yet or rotation failed — not critical
	}
}
