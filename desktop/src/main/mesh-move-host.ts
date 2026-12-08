// mesh-move-host.ts — what the app tells the Mesh about running, ending and starting its own sessions, for "run it there" (the app side of mesh/move-bridge.ts).
// Kept outside mesh/ for the same reason mesh-host-app.ts is: the Mesh must not import the session manager. Everything here is a thin translation to code the app already has.
import fs from 'node:fs';
import path from 'node:path';
import type { MoveHostApp } from './mesh/move-bridge';
import { meshHost } from './mesh/watch/app-bridge';
import { resolveChatModel, type HostModels } from './host-models';
import type { ModelBinding } from '../shared/provider-types';

export interface MoveHostDeps {
  /** The computer's own record of a session: a reply being written or about to be (a send taken whose line is not recorded yet), and messages waiting to be sent. */
  busy(sessionId: string): { reply: boolean; waiting: boolean };
  /** The app's own teardown (the one session:destroy runs). */
  destroySession(sessionId: string): Promise<boolean>;
  /** The window that owns a session (null: none, a phone's, or unknown). */
  ownerOf(sessionId: string): number | null;
  /** The app's own session start with no window attached (what a phone's session:create runs): the session belongs to the primary window as a background tab, no focus taken. */
  createSession(opts: { name: string; cwd: string; skipPermissions: boolean; provider: 'claude' | 'native'; resumeSessionId: string; model?: string; binding?: ModelBinding }): Promise<unknown>;
  /** The provider id a live assistant session runs on (null: none or not an assistant chat). */
  providerOf(sessionId: string): string | null;
  /** THIS device's own list of models for that kind of chat: the same function the watching model picker's `models:available` answers from (host-models.ts). */
  modelsFor(runtime: string): Promise<HostModels>;
  /** The account's sign-in state ('signed-in' | 'signed-out' | 'not-installed' | 'unknown'). */
  claudeSignIn(): Promise<string>;
}

export function makeMoveHost(d: MoveHostDeps): MoveHostApp {
  const sessionOf = (chat: string): string | null => meshHost()?.sessionIdForChat(chat) ?? null;
  return {
    hasSession: (chat) => sessionOf(chat) !== null,
    replyRunning: (chat) => { const s = sessionOf(chat); return s ? d.busy(s).reply : false; },
    messageWaiting: (chat) => { const s = sessionOf(chat); return s ? d.busy(s).waiting : false; },
    providerOf: (chat) => { const s = sessionOf(chat); return s ? d.providerOf(s) : null; },
    async endSession(chat) {
      const s = sessionOf(chat);
      if (!s) return { windowId: null };
      const windowId = d.ownerOf(s);
      await d.destroySession(s);
      return { windowId };
    },
    async canStart(a) {
      if (a.cwd) { try { if (!(await fs.promises.stat(a.cwd)).isDirectory()) return 'project-missing'; } catch { return 'project-missing'; /* benign: not there = missing */ } }
      // WHY one model check for every kind of chat: the target's OWN list (host-models.ts) decides, so a move is refused `model-missing` exactly when the model picker of a watching device would not offer the chat's model.
      // An assistant ("native") chat is started on the SAME provider and model it ran on, when this device has that pair: the person asked for this by tapping Move and confirming, and the resume-time picker's rule
      // ("never auto-launch a binding", App.tsx) exists so a chat never starts on a stale or absent model, which this exact-match check against the target's list also prevents.
      if (!resolveChatModel(await d.modelsFor(a.runtime), a.runtime, a.model, a.provider).ok) return 'model-missing';
      if (a.runtime === 'native') return null; // the assistant's own providers carry their own sign-in; the Claude account state below does not apply to them
      const state = await d.claudeSignIn();
      if (state === 'signed-out' || state === 'not-installed') return 'signed-out';
      return null;
    },
    async startSession(a) {
      if (sessionOf(a.chat)) return true;
      if (!a.cwd) return false;
      const picked = resolveChatModel(await d.modelsFor(a.runtime), a.runtime, a.model, a.provider);
      if (!picked.ok) return false; // the device lost the model between the check and the start: the chat stays this device's and starts when someone opens it
      const native = a.runtime === 'native';
      try {
        await d.createSession({ name: path.basename(a.cwd), cwd: a.cwd, skipPermissions: false, provider: native ? 'native' : 'claude', resumeSessionId: a.sessionId, ...(picked.alias ? { model: picked.alias } : {}), ...(picked.binding ? { binding: picked.binding } : {}) });
      } catch { return false; /* benign: the caller logs that the chat did not start and leaves it this device's */ }
      return sessionOf(a.chat) !== null;
    },
    async alwaysAllow(cwd) {
      if (!cwd) return false;
      try {
        const j = JSON.parse(await fs.promises.readFile(path.join(cwd, '.claude', 'settings.local.json'), 'utf8')) as { permissions?: { allow?: unknown } };
        return Array.isArray(j.permissions?.allow) && j.permissions.allow.length > 0;
      } catch (e) { if ((e as { code?: string }).code === 'ENOENT') return false; return false; /* benign: an unreadable settings file is "no rules known"; the popup then says nothing about them */ }
    },
  };
}
