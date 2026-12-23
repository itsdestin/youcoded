// integrations.ts — integrations:list / status / install / uninstall / configure / connect (Settings and the Marketplace's
// integrations tab), both doors. An integration installs on the computer that runs this backend; its sign-in is a command
// the person runs in a chat. The installer is built in ipc-handlers.ts and bound here.
import { IPC } from '../../shared/backend-contract';
import { listWithState, type IntegrationInstaller } from '../integration-installer';
import { defineChannel, type MainChannelDef } from './channel-def';
import { isVisitor } from './file-gates';

let installer: IntegrationInstaller | null = null;
export function bindIntegrations(next: IntegrationInstaller): void { installer = next; }
const need = (): IntegrationInstaller => { if (!installer) throw new Error('integrations are not ready'); return installer; };

export const integrationsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.INTEGRATIONS_LIST, kind: 'handle', handler: () => listWithState(need()) }),
  defineChannel({ name: IPC.INTEGRATIONS_STATUS, kind: 'handle', handler: ({ slug }) => need().status(slug) }),
  // A phone's press does not open a password window on the computer: nobody may be there to see it.
  defineChannel({ name: IPC.INTEGRATIONS_INSTALL, kind: 'handle', handler: ({ slug }, ctx) => need().install(slug, { fetchGit: !isVisitor(ctx) }) }),
  defineChannel({ name: IPC.INTEGRATIONS_UNINSTALL, kind: 'handle', handler: ({ slug }) => need().uninstall(slug) }),
  defineChannel({ name: IPC.INTEGRATIONS_CONFIGURE, kind: 'handle', handler: ({ slug, settings }) => need().configure(slug, settings) }),
  defineChannel({ name: IPC.INTEGRATIONS_CONNECT, kind: 'handle', handler: ({ slug }) => need().connect(slug) }),
];
