// automations.ts — the automations:* channels, one table entry each, served to the computer's windows and
// to a phone (pages-finish step 4). The service and its `automations:changed` push live in
// main/automations/automations-service.ts.
//
// WHY every entry is open to a PAIRED phone or remote browser: Destin, step 4 after-build deck, Q-phones
// (2026-12-02): "Everything ... the objective needs to be for the phone/computer to be at full parity", with
// automations in time not owned by one device (the Mesh). Pinned in tests/fixtures/phone-open-channels.json.
// Today the run itself still happens on the computer; the phone is a second set of controls for it.
// Nothing here is reachable from inside a page: a page's own button goes through the page kit's door,
// which may only start an automation linked to that page.
import { IPC } from '../../shared/backend-contract';
import type { AutomationSummary } from '../../shared/automation-types';
import { getAutomationsService } from '../automations/automations-service';
import { defineChannel, type MainChannelDef } from './channel-def';

const str = (v: unknown) => String(v ?? '');

export const automationsChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.AUTOMATIONS_LIST, kind: 'handle', handler: async () => (await getAutomationsService()?.list()) ?? [] }),
  defineChannel({ name: IPC.AUTOMATIONS_RUNS, kind: 'handle', handler: async (p) => (await getAutomationsService()?.runs(str(p?.id))) ?? [] }),
  defineChannel({
    name: IPC.AUTOMATIONS_SAVE, kind: 'handle',
    handler: async (p) => {
      const svc = getAutomationsService();
      const job = p?.job as AutomationSummary | undefined;
      if (!svc || !job || typeof job.id !== 'string' || typeof job.name !== 'string' || !Array.isArray(job.tools)) throw new Error('This automation could not be saved.');
      return svc.save(job);
    },
  }),
  defineChannel({ name: IPC.AUTOMATIONS_SET_ENABLED, kind: 'handle', handler: async (p) => (await getAutomationsService()?.setEnabled(str(p?.id), p?.enabled === true)) ?? [] }),
  defineChannel({ name: IPC.AUTOMATIONS_RUN_NOW, kind: 'handle', handler: async (p) => (await getAutomationsService()?.runNow(str(p?.id)))?.jobs ?? [] }),
  defineChannel({ name: IPC.AUTOMATIONS_STOP, kind: 'handle', handler: async (p) => (await getAutomationsService()?.stopRuns(str(p?.id))) ?? [] }),
  defineChannel({
    name: IPC.AUTOMATIONS_ANSWER, kind: 'handle',
    handler: async (p) => (await getAutomationsService()?.answer(str(p?.id), p?.allow === true, typeof p?.note === 'string' ? p.note : undefined, p?.fromNowOn === true, typeof p?.question === 'string' ? p.question : undefined)) ?? [],
  }),
  // A page's own button (`job`) or event (`event`). `pageId` comes from the app's page host, never from the
  // page's code, and the service starts only automations linked to that page.
  defineChannel({
    name: IPC.AUTOMATIONS_PAGE_START, kind: 'handle',
    handler: async (p) => {
      const svc = getAutomationsService();
      if (!svc) return { ok: false, message: 'Automations are not available here.' };
      const pageId = str(p?.pageId);
      if (typeof p?.event === 'string') {
        const results = await svc.eventFromPage(pageId, p.event, typeof p.data === 'string' ? p.data : undefined);
        return { ok: results.some((r) => r.started) };
      }
      const r = await svc.startFromPage(pageId, str(p?.job), { kind: 'button' });
      return r.started ? { ok: true } : { ok: false, message: r.message };
    },
  }),
  defineChannel({
    name: IPC.AUTOMATIONS_TRANSCRIPT, kind: 'handle',
    handler: async (p) => (await getAutomationsService()?.transcript(str(p?.id), str(p?.runId), typeof p?.before === 'number' ? p.before : undefined))
      ?? { ok: false as const, error: 'Automations are not available here.' },
  }),
  defineChannel({ name: IPC.AUTOMATIONS_REMOVE, kind: 'handle', handler: async (p) => (await getAutomationsService()?.remove(str(p?.id))) ?? [] }),
];
