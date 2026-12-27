#!/usr/bin/env node
const net = require('net');
const fs = require('fs');
const path = require('path');
// No shared-name fallback: these hooks run for every `claude` on the machine, and another account
// could create a fixed socket name to read messages and answer permission asks. No name: do nothing.
const PIPE_NAME = process.env.CLAUDE_DESKTOP_PIPE;
if (!PIPE_NAME) process.exit(0);

// What the app has to tell a resumed conversation once. The file goes as it is read, so no later start and no program the chat runs gets it again.
function giveStartNote(payload) {
  const file = process.env.YOUCODED_START_NOTE;
  if (!file) return;
  try {
    const event = JSON.parse(payload);
    if (event.hook_event_name !== 'SessionStart' || event.source !== 'resume') return;
    const note = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    fs.rmdirSync(path.dirname(file));
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: note } }));
  } catch {}
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  giveStartNote(input);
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
