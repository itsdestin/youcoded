// mesh-move-host.ts — what the app tells the Mesh about running, ending and starting its own sessions, for "run it there" (the app side of mesh/move-bridge.ts).
// Kept outside mesh/ for the same reason mesh-host-app.ts is: the Mesh must not import the session manager. Everything here is a thin translation to code the app already has.
import fs from 'node:fs';
import path from 'node:path';
import type { MoveHostApp } from './mesh/move-bridge';
import { meshHost } from './mesh/watch/app-bridge';
import { claudeAliasForModelId } from '../shared/model-ids';

export interface MoveHostDeps {
  /** The computer's own record of a session: is a turn in flight? */
  working(sessionId: string): boolean;
  /** The app's own teardown (the one session:destroy runs). */
  destroySession(sessionId: string): Promise<boolean>;
  /** The window that owns a session (null: none, a phone's, or unknown). */
  ownerOf(sessionId: string): number | null;
  /** The app's own session start with no window attached (what a phone's session:create runs): the session belongs to the primary window as a background tab, no focus taken. */
  createSession(opts: { name: string; cwd: string; skipPermissions: boolean; provider: 'claude'; resumeSessionId: string; model?: string }): Promise<unknown>;
  /** The account's sign-in state ('signed-in' | 'signed-out' | 'not-installed' | 'unknown'). */
  claudeSignIn(): Promise<string>;
}

export function makeMoveHost(d: MoveHostDeps): MoveHostApp {
  const sessionOf = (chat: string): string | null => meshHost()?.sessionIdForChat(chat) ?? null;
  return {
    hasSession: (chat) => sessionOf(chat) !== null,
    replyRunning: (chat) => { const s = sessionOf(chat); return s ? d.working(s) : false; },
    async endSession(chat) {
      const s = sessionOf(chat);
      if (!s) return { windowId: null };
      const windowId = d.ownerOf(s);
      await d.destroySession(s);
      return { windowId };
    },
    async canStart(a) {
      if (a.cwd) { try { if (!(await fs.promises.stat(a.cwd)).isDirectory()) return 'project-missing'; } catch { return 'project-missing'; /* benign: not there = missing */ } }
      // WHY a chat of the assistant's own runtime is refused: its resume always asks the person for a model first (App.tsx "NEVER auto-launch a binding"), so it cannot start by itself.
      if (a.runtime === 'native') return 'cannot-start';
      // WHY the model is checked by name: a Claude chat needs a Claude model, which this device has when it is signed in; any other model name is not one this device can run for a Claude chat.
      if (a.model && !claudeAliasForModelId(a.model)) return 'model-missing';
      const state = await d.claudeSignIn();
      if (state === 'signed-out' || state === 'not-installed') return 'signed-out';
      return null;
    },
    async startSession(a) {
      if (sessionOf(a.chat)) return true;
      if (a.runtime === 'native' || !a.cwd) return false;
      const alias = a.model ? claudeAliasForModelId(a.model) : null;
      try {
        await d.createSession({ name: path.basename(a.cwd), cwd: a.cwd, skipPermissions: false, provider: 'claude', resumeSessionId: a.sessionId, ...(alias ? { model: alias } : {}) });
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
