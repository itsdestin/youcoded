#!/usr/bin/env node
const net = require('net');
// No shared-name fallback: these hooks run for every `claude` on the machine, and another account
// could create a fixed socket name to read messages and answer permission asks. No name: do nothing.
const PIPE_NAME = process.env.CLAUDE_DESKTOP_PIPE;
if (!PIPE_NAME) process.exit(0);

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  // Inject our desktop session ID into the payload
  const desktopSessionId = process.env.CLAUDE_DESKTOP_SESSION_ID;
  if (desktopSessionId) {
    try {
      const parsed = JSON.parse(input);
      parsed._desktop_session_id = desktopSessionId;
      // A `claude` started inside a session inherits our id, so also send CLAUDE_PID: the app accepts
      // only the first process per session, and accepts all when it is absent.
      if (process.env.CLAUDE_PID) parsed._claude_pid = process.env.CLAUDE_PID;
      input = JSON.stringify(parsed);
    } catch {}
  }

  // Fire-and-forget: write payload + newline, then close
  const client = net.createConnection(PIPE_NAME, () => {
    client.end(input + '\n', () => {
      process.exit(0);
    });
  });

  client.setTimeout(5000, () => {
    client.destroy();
    process.exit(0);
  });

  client.on('error', () => {
    process.exit(0);
  });
});
