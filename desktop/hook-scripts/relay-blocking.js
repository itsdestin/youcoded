#!/usr/bin/env node
/**
 * Blocking relay for PermissionRequest hooks: sends the hook JSON over the app's socket and waits.
 * Server closes silently: exit 0. Server writes JSON: wrap in hookSpecificOutput, exit 0.
 * Timeout: exit 2 (deny).
 */
const net = require('net');
// WHY no shared-name fallback: no private socket name means do nothing (full reason in relay.js).
const PIPE_NAME = process.env.CLAUDE_DESKTOP_PIPE;
if (!PIPE_NAME) process.exit(0);
// 21d30m: longer than the app's 21d hold (hook-relay.ts APP_HOLD_MS), shorter than the settings.json
// hook timeout (1818000s), which if it fired would give no decision and leave questions waiting forever.
// Keep them unequal. Pinned by permission-timeout-margins.test.ts.
const TIMEOUT_MS = parseInt(process.env.CLAUDE_RELAY_TIMEOUT || '1816200000', 10);

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const desktopSessionId = process.env.CLAUDE_DESKTOP_SESSION_ID;
  if (desktopSessionId) {
    try {
      const parsed = JSON.parse(input);
      parsed._desktop_session_id = desktopSessionId;
      // WHY CLAUDE_PID: first process heard from wins per session (full reason in relay.js).
      if (process.env.CLAUDE_PID) parsed._claude_pid = process.env.CLAUDE_PID;
      input = JSON.stringify(parsed);
    } catch {}
  }

  const client = net.createConnection(PIPE_NAME, () => {
    client.write(input + '\n');
  });

  let response = '';

  client.on('data', (chunk) => {
    response += chunk;
    const nlIndex = response.indexOf('\n');
    if (nlIndex >= 0) {
      const line = response.substring(0, nlIndex).trim();
      client.destroy();
      try {
        const appDecision = JSON.parse(line);
        const output = {
          hookSpecificOutput: {
            hookEventName: 'PermissionRequest',
            decision: appDecision.decision,
          },
        };
        process.stdout.write(JSON.stringify(output) + '\n');
        process.exit(0);
      } catch {
        process.exit(0);
      }
    }
  });

  client.on('end', () => {
    process.exit(0);
  });

  client.setTimeout(TIMEOUT_MS, () => {
    client.destroy();
    process.exit(2);
  });

  client.on('error', () => {
    process.exit(0);
  });
});
