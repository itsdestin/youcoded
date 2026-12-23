// The updater's own lines in ~/.claude/desktop.log (card #238): what a check was offered and how a download or
// install ended. Local only, and only version numbers, channels and short codes: an error's text can name folders.
import { log } from './logger';

export function createUpdateLog() {
  // A check runs every half hour: only a different answer is worth a line in a file capped at 500.
  let lastCheck = '';
  const check = (level: 'INFO' | 'WARN', msg: string, extra: Record<string, unknown>) => {
    const key = `${msg}|${JSON.stringify(extra)}`;
    if (key === lastCheck) return;
    lastCheck = key;
    log(level, 'update', msg, extra);
  };
  return {
    check,
    note: (msg: string, extra: Record<string, unknown>) => log('INFO', 'update', msg, extra),
    warn: (msg: string, extra: Record<string, unknown>) => log('WARN', 'update', msg, extra),
  };
}
