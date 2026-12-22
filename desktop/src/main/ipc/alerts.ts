// alerts.ts — Settings → Notifications: alerts:get / alerts:set / alerts:test. This computer's own windows only:
// a phone keeps its own notifications, and a browser gets none.
import { IPC } from '../../shared/backend-contract';
import type { AlertPrefs, AlertSettings, AlertTestResult } from '../../shared/alert-types';
import { defineChannel, type MainChannelDef } from './channel-def';

interface AlertsService {
  settings(): Promise<AlertSettings>;
  set(patch: Partial<AlertPrefs>): Promise<AlertSettings>;
  test(): Promise<AlertTestResult>;
}
let service: AlertsService | null = null;
export function bindAlerts(next: AlertsService | null): void { service = next; }
const need = (): AlertsService => { if (!service) throw new Error('alerts are not ready'); return service; };

export const alertChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.ALERTS_GET, kind: 'handle', desktopOnly: true, handler: () => need().settings() }),
  defineChannel({
    name: IPC.ALERTS_SET, kind: 'handle', desktopOnly: true,
    // IPC input is untrusted: only real booleans change a switch.
    handler: (payload) => need().set({
      ...(typeof payload?.replyFinished === 'boolean' ? { replyFinished: payload.replyFinished } : {}),
      ...(typeof payload?.waiting === 'boolean' ? { waiting: payload.waiting } : {}),
    }),
  }),
  defineChannel({ name: IPC.ALERTS_TEST, kind: 'handle', desktopOnly: true, handler: () => need().test() }),
];
