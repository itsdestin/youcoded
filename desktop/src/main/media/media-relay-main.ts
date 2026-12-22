// The media relay's main-process lifecycle (card 267 task 5), the sibling of assistant-browser/browser-main.ts: start the socket in the
// background, deploy the script and config once per app run, re-create the socket if something deletes it, stop at quit.
import { app } from 'electron';
import { log } from '../logger';
import { getMediaSupport } from './service';
import { MediaRelayServer, deployMediaRelay, setMediaRelayAttachment } from './claude-code-media-mcp';

interface Sessions {
  getSession(id: string): { provider?: string; cwd?: string } | undefined;
  on(event: 'session-created', cb: () => void): unknown;
}
interface Records { toolNameOf(sessionId: string, toolUseId: string): string | undefined }

let relay: MediaRelayServer | null = null;

/** Startup, in the background: a Claude Code session that starts first simply goes without the media tool (logged). */
export function startMediaRelay(sessions: Sessions, records: Records): void {
  void startRelay(sessions, records).catch((e) => log('WARN', 'Media', 'relay did not start — Claude Code sessions start without media tools', { error: String(e) }));
}

async function startRelay(sessions: Sessions, records: Records): Promise<void> {
  const server = new MediaRelayServer({
    // WHY late-bound: the runner is installed by registerIpcHandlers; until then a call is told to try again rather than throwing.
    run: async (req) => getMediaSupport()?.runner.run(req) ?? { text: 'Making pictures is not ready yet. Try again in a moment.', isError: true },
    isClaudeSession: (id) => sessions.getSession(id)?.provider === 'claude', // WHY: same test as the Browser relay
    toolNameOf: (id, toolUseId) => records.toolNameOf(id, toolUseId),
    cwdOf: (id) => sessions.getSession(id)?.cwd,
    log: (level, msg, data) => log(level, 'Media', msg, data),
  });
  const socketPath = await server.start();
  relay = server;
  sessions.on('session-created', () => { void server.ensureListening(); });
  let nodePath = 'node';
  try { nodePath = await (require('which') as (cmd: string) => Promise<string>)('node'); } catch { /* benign: bare 'node' */ }
  const att = await deployMediaRelay(app.getPath('userData'), nodePath, socketPath, server.token);
  server.serverId = att.serverId;
  setMediaRelayAttachment(att);
}

export function stopMediaRelay(): Promise<void> {
  return (relay?.stop() ?? Promise.resolve()).then(() => undefined, () => undefined);
}
