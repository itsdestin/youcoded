// mesh-host-app.ts — what the app tells the Mesh about its own sessions (the app side of mesh/watch/app-bridge.ts).
//
// The mesh must not import the session manager or the channel table, so this file (outside mesh/) builds the small `MeshHostApp` the mesh asks for. It is bound once
// by ipc-handlers.ts. Every peer call goes through the CHANNEL TABLE with a `peer` context: only entries marked `peerAllowed` run (channel-table.ts), so the same
// handlers a window or phone uses answer another device, with the same checks, and nothing else can be reached.
import { isClaudeCode } from '../shared/session-capabilities';
import type { RemoteNativeRuntime } from './create-runtime';
import type { MeshHostApp } from './mesh/watch/app-bridge';
import { findChannel, serveRemoteChannel } from './ipc/channel-table';
import { storeUpload, uploadDir } from './upload-store';
import { isPhoneDeniedFile } from './phone-read-deny';
import { isSensitivePath } from './artifacts/read-binary-access';
import { canonicalize } from '../shared/artifacts/canonicalize';
import { byKind, isMeshChatKind, travellingKind } from '../shared/mesh-chat-kind';

export interface MeshHostAppDeps {
  /** Is this app session alive (not destroyed)? */
  isLive(sessionId: string): boolean;
  /** 'native' for the assistant's own sessions, anything else is Claude Code. */
  providerOf(sessionId: string): string | undefined;
  /** App session id -> the Claude Code conversation id (sessionIdMap). */
  claudeIdOf(sessionId: string): string | undefined;
  startedAt?(sessionId: string): number | undefined;
  /** Every (app session id, Claude conversation id) pair. */
  claudePairs(): Iterable<[string, string]>;
  /** The project folder a session runs in. */
  cwdOf?(sessionId: string): string | undefined;
  runtime(): RemoteNativeRuntime | null;
  /** The app's own teardown (the one session:destroy runs). */
  destroySession?(sessionId: string): Promise<boolean>;
  /** Which open of a live session this is (a token minted when it started), or null. */
  instanceOf?(sessionId: string): string | null;
  /** A line for the app log at INFO (ids and words only). */
  info?(line: string): void;
  /** Sessions started to resume a Claude Code conversation: [session id, conversation id]. They are that chat from the start, before the program has reported in. */
  resuming?(): Iterable<readonly [string, string]>;
  /** session-opens.ts, keyed by conversation id. */
  latestOpen?(conversation: string): Promise<string | undefined>;
  restarting?(conversation: string, on: boolean): void;
  forgetOpen?(conversation: string): void;
  noteSaid?(sessionId: string, by: string): void;
  saidOf?(sessionId: string): number;
  takingOver?(conversation: string, act: number | null): void;
  seenClose?(conversation: string, at: number): void;
  outlived?(conversation: string, closedAt: readonly number[]): Promise<string | undefined>;
  usedSince?(conversation: string, open: string, seen: number, closer: string): Promise<boolean>;
  /** Drop one open (by its token) from the Welcome back offer, the screen that lists chats to reopen after a restart. */
  forgetWelcomeBack?(instance: string): void;
  broadcast(channel: string, payload: unknown): void;
  /** The computer's own copy of a session's terminal (session-screens.ts). */
  terminalScreen?: MeshHostApp['terminalScreen'];
  lendWidth?: MeshHostApp['lendWidth'];
}

export function makeMeshHostApp(d: MeshHostAppDeps): MeshHostApp {
  const serve = async (channel: string, payload: unknown, peer: { deviceId: string; audienceId: number }): Promise<unknown> => {
    const def = findChannel(channel);
    if (!def) throw new Error('no-such-channel');
    const out = await serveRemoteChannel(def, payload, {
      door: 'remote', runtime: d.runtime(), peer: true, deviceId: peer.deviceId,
      // WHY the audience id is left out for session:open: with one, the handler would register this device as a PHONE socket of the session (held pushes, the phone's
      // delivery list). A watching device is fed by the mesh router instead, so it must not be in the phones' audience.
      ...(channel === 'session:open' ? {} : { audienceId: peer.audienceId }),
      broadcast: d.broadcast,
    });
    return out.reply ? out.payload : null;
  };
  return {
    ...(d.terminalScreen ? { terminalScreen: d.terminalScreen } : {}),
    ...(d.lendWidth ? { lendWidth: d.lendWidth } : {}),
    sessionIdForChat(chatId) {
      const i = chatId.indexOf(':'); if (i < 0) return null;
      const kind = chatId.slice(0, i); const id = chatId.slice(i + 1);
      // (their conversation id IS the app's session id)
      if (!isMeshChatKind(kind)) return null;
      const own = (): string | null => (d.isLive(id) && d.providerOf(id) === kind ? id : null);
      return byKind<() => string | null>(kind, {
        native: own, antigravity: own,
        'claude-code': () => {
          // WHY a positive test: the other kinds' ids sit in the same map as Claude Code's, and `!== 'native'` took one for a Claude Code chat.
          for (const [desktopId, claudeId] of d.claudePairs()) if (claudeId === id && d.isLive(desktopId) && isClaudeCode(d.providerOf(desktopId))) return desktopId;
          for (const [desktopId, claudeId] of d.resuming?.() ?? []) if (claudeId === id && !d.claudeIdOf(desktopId) && d.isLive(desktopId) && isClaudeCode(d.providerOf(desktopId))) return desktopId;
          return null;
        },
      })();
    },
    chatIdForSession(sessionId) {
      if (!d.isLive(sessionId)) return null;
      const provider = d.providerOf(sessionId);
      const kind = travellingKind(provider);
      if (!kind) return null;   // no Mesh id: nothing about this session is listed or sent
      // (the assistant's and Antigravity's conversation id IS the app's session id)
      if (byKind(kind, { 'claude-code': false, native: true, antigravity: true })) return `${kind}:${sessionId}`;
      const claude = d.claudeIdOf(sessionId) ?? [...(d.resuming?.() ?? [])].find(([s]) => s === sessionId)?.[1];
      return claude ? `claude-code:${claude}` : null;
    },
    // Destin: closing a chat on any device closes it everywhere. WHY the app's own teardown (destroySession): it is exactly what the chat's own X runs, so a reply being written is stopped the same way and the
    // chat stays on disk and in the Resume list. WHY only a live session whose OPEN is named (instanceOf): a close names the open it saw, so a session started since (a resume on another device, a move) is never touched.
    // WHY Welcome back is cleared by open even with no live session: a device that was off when the chat was closed must not offer that open as still open when it comes back.
    instanceOf: (sessionId) => d.instanceOf?.(sessionId) ?? null,
    latestOpen: async (chatId) => (await d.latestOpen?.(chatId.slice(chatId.indexOf(':') + 1))) ?? null,
    noteSaid: (sessionId, by) => d.noteSaid?.(sessionId, by),
    saidOf: (sessionId) => d.saidOf?.(sessionId) ?? 0,
    takingOver: (chatId, act) => d.takingOver?.(chatId.slice(chatId.indexOf(':') + 1), act),
    seenClose: (chatId, at) => d.seenClose?.(chatId.slice(chatId.indexOf(':') + 1), at),
    outlived: async (chatId, closedAt) => d.outlived?.(chatId.slice(chatId.indexOf(':') + 1), closedAt),
    usedSince: async (chatId, open, seen, closer) => (await d.usedSince?.(chatId.slice(chatId.indexOf(':') + 1), open, seen, closer)) ?? false,
    restarting: (chatId, on) => d.restarting?.(chatId.slice(chatId.indexOf(':') + 1), on),
    forgetOpen: (chatId) => d.forgetOpen?.(chatId.slice(chatId.indexOf(':') + 1)),
    async closeChat(chatId, instances) {
      const live = this.sessionIdForChat(chatId);
      const liveOpen = live ? d.instanceOf?.(live) ?? null : null;
      if (live && liveOpen && instances.includes(liveOpen)) { d.info?.(`close: ending the session here (open ${liveOpen.slice(0, 8)} was closed on another device)`); await d.destroySession?.(live); }
      else d.info?.(live ? 'close: left the session running (it is a different open than the one closed)' : 'close: no session running here');
      for (const i of instances) d.forgetWelcomeBack?.(i);
    },
    // Destin, watching deck W-13, 2026-12-07: full parity. A message from another device may name files only in the upload folder or this chat's own project (symlinks resolved by the host port).
    attachmentRoots: (sessionId) => [uploadDir(), ...(d.cwdOf?.(sessionId) ? [d.cwdOf(sessionId) as string] : [])],
    projectDir: (sessionId) => d.cwdOf?.(sessionId),
    // ONE combined never-hand-over check: the phone gate's list (.ssh, credentials, keys) AND the read-binary gate's (.env, .env.*, .envrc ...)
    attachmentDenied: async (resolved) => (await isPhoneDeniedFile(resolved, resolved)) || isSensitivePath(canonicalize(resolved, null)),
    // the same function a phone's file:upload ends in: one cap, one folder, one file mode
    async saveUpload(name, bytes) {
      const out = await storeUpload(name, bytes);
      if ('error' in out) throw Object.assign(new Error(out.error), { refusal: out.error === 'Upload failed' ? 'host-error' : 'upload-refused' });
      return out;
    },
    open: (sessionId, peer) => serve('session:open', { sessionId }, peer),
    call: (peer, channel, payload) => serve(channel, payload, peer),
    startedAt: (sessionId) => d.startedAt?.(sessionId),
  };
}
