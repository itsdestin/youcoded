// ui.ts — the small singles: platform:get, commands:list, ui:action (both directions), and system:notify-stack-state.
//
// platform:get answers the COMPUTER's platform on both doors. ui:action (from a phone) and ui:action:broadcast
// (from a window) are the two directions of one relay.
import { IPC } from '../../shared/backend-contract';
import { defineChannel, type MainChannelDef } from './channel-def';

/** What main hands over: the slash-command list (CommandProvider) and the hook that tells this computer's windows a phone
 *  sent a screen action (sessionManager emits 'ui-action', which main forwards to the windows). */
interface UiDeps {
  getCommands(): Promise<unknown[]>;
  emitUiAction(action: unknown): void;
}
let deps: UiDeps | null = null;
export function bindUi(next: UiDeps): void { deps = next; }

export const uiChannels: MainChannelDef[] = [
  // The raw Node code, for gating UI; the renderer humanises it (platform-display.ts).
  defineChannel({ name: IPC.PLATFORM_GET, kind: 'handle', handler: () => process.platform }),

  // The merged slash-command list for the CommandDrawer (and the phone's / menu). Before main hands it over: empty.
  defineChannel({ name: IPC.COMMANDS_LIST, kind: 'handle', handler: async () => (deps ? deps.getCommands() : []) }),

  // UI action sync, phone to everyone else: forwarded to the other phones and to this computer's windows. Phone-only.
  defineChannel({
    name: 'ui:action', kind: 'on', remoteOnly: true,
    handler: (payload, ctx) => {
      ctx.remote?.relayToOthers({ type: 'ui:action', payload });
      deps?.emitUiAction(payload);
    },
  }),
  // UI action sync, a window to every phone.
  defineChannel({
    name: IPC.UI_ACTION_BROADCAST, kind: 'on', desktopOnly: true,
    handler: (action, ctx) => ctx.desktop?.sendToPhones({ type: 'ui:action', payload: action }),
  }),

  // No-op: Electron has no hardware back button. Kept so the channel exists on every surface.
  defineChannel({ name: IPC.SYSTEM_NOTIFY_STACK_STATE, kind: 'on', desktopOnly: true, handler: () => {} }),

];
