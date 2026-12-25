// The Connect-GitHub modal's channels, open to windows and phones: both drive the same device flow
// (github-connect.ts). The access token never enters any payload.
import { IPC } from '../../shared/backend-contract';
import { installGh } from '../github-auth';
import { combinedGithubStatus } from '../github-client';
import { getGithubConnect, disconnectGithub } from '../github-connect';
import { defineChannel, type MainChannelDef } from './channel-def';

export const githubChannels: MainChannelDef[] = [
  // authed = stored app token OR gh login, so connecting in-app needs no gh at all.
  defineChannel({ name: IPC.GITHUB_STATUS, kind: 'handle', handler: () => combinedGithubStatus() }),
  // Completion arrives as the github:connect-done push, fanned out to every client.
  defineChannel({ name: IPC.GITHUB_CONNECT_START, kind: 'handle', handler: async () => { const gc = getGithubConnect(); return gc ? await gc.start() : { error: 'unavailable' as const }; } }),
  defineChannel({ name: IPC.GITHUB_CONNECT_CANCEL, kind: 'handle', handler: () => { getGithubConnect()?.cancel(); return { ok: true as const }; } }),
  defineChannel({ name: IPC.GITHUB_INSTALL_GH, kind: 'handle', handler: () => installGh() }),
  defineChannel({ name: IPC.GITHUB_DISCONNECT, kind: 'handle', handler: () => disconnectGithub() }),
];
