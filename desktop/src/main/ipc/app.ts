// app.ts — the app's own settings and signals: app:restart, performance:get-config / set-config, attention:report /
// get-summary and remote:attention-changed (the computer's own windows only), and attention:presence (every screen).
//
// The attention SUMMARY reaches a phone through status:data, not through these.
import { IPC } from '../../shared/backend-contract';
import type { AttentionReport, AttentionSummary } from '../../shared/types';
import { loadConfigSync, writeConfig, getAppliedAtLaunch, getCachedGpu } from '../performance-config';
import { defineChannel, type MainChannelDef } from './channel-def';
import { claimDrawingOffer, drawingWithoutGpu } from '../drawing-status';

/** What main hands over: the attention bookkeeping that lives beside the window list (main.ts) and the status relay that
 *  tells phones a session's attention changed (ipc-handlers.ts). */
interface AppDeps {
  /** A window reports one session's attention state; main aggregates across windows and fans the summary out. */
  reportAttention(windowId: number, payload: AttentionReport): void;
  attentionSummary(): AttentionSummary;
  /** A window or phone says what it shows and that the person is using it (reply-attention.ts). */
  presence(door: 'desktop' | 'remote', screenId: number, said: { sessionId: string | null; front: boolean; input: boolean; hello: boolean }): void;
  /** A window says a session's attention classifier changed; phones hear it without waiting for the status timer. */
  attentionChanged(payload: { sessionId: string; state: string }): void;
  /** Ask about open chats, then restart (update-restart.ts createRestartNow). */
  restartNow(from?: number): Promise<void>;
}
// main.ts and ipc-handlers.ts each bind their own part.
const deps: Partial<AppDeps> = {};
export function bindApp(next: Partial<AppDeps>): void { Object.assign(deps, next); }
const need = <K extends keyof AppDeps>(key: K): AppDeps[K] => { const fn = deps[key]; if (!fn) throw new Error('app signals are not ready'); return fn; };

export const appChannels: MainChannelDef[] = [
  // Restarting ends every chat, so main asks first.
  defineChannel({ name: IPC.APP_RESTART, kind: 'handle', desktopOnly: true, handler: (_payload, ctx) => need('restartNow')(ctx?.sender?.id) }),

  // The GPU switch is applied at module load in main.ts, so set-config only persists it; the renderer prompts a restart.
  defineChannel({
    name: IPC.PERFORMANCE_GET_CONFIG, kind: 'handle', desktopOnly: true,
    handler: () => {
      const cfg = loadConfigSync();
      const gpu = getCachedGpu();
      return { preferPowerSaving: cfg.preferPowerSaving, appliedAtLaunch: getAppliedAtLaunch(), multiGpuDetected: gpu.multiGpuDetected, gpuList: gpu.gpuList };
    },
  }),
  defineChannel({
    name: IPC.PERFORMANCE_SET_CONFIG, kind: 'handle', desktopOnly: true,
    handler: (payload) => {
      // IPC inputs are untrusted: coerce to a strict boolean.
      writeConfig({ preferPowerSaving: payload?.preferPowerSaving === true });
      return { ok: true as const };
    },
  }),

  // Asked with claim: true by the Reduce visual effects offer; only the first window per launch gets claimed: true.
  defineChannel({
    name: IPC.PERFORMANCE_DRAWING, kind: 'handle', desktopOnly: true,
    handler: (payload) => {
      const withoutGpu = drawingWithoutGpu();
      return payload?.claim === true ? { withoutGpu, claimed: claimDrawingOffer() } : { withoutGpu };
    },
  }),

  // Renderers push per-session attention here; main aggregates across windows (main.ts owns the map and the debounce).
  defineChannel({ name: IPC.ATTENTION_REPORT, kind: 'on', desktopOnly: true, handler: (payload, ctx) => need('reportAttention')(ctx.sender?.id ?? -1, payload) }),
  // Pull-style companion to the SESSION_ATTENTION_SUMMARY push: a window opened mid-turn draws the right dot at once.
  defineChannel({ name: IPC.ATTENTION_GET_SUMMARY, kind: 'handle', desktopOnly: true, handler: () => need('attentionSummary')() }),
  // Open to phones too: a reply seen anywhere is seen everywhere, and this only changes what counts as read.
  defineChannel({
    name: IPC.ATTENTION_PRESENCE, kind: 'on',
    handler: (payload, ctx) => {
      const id = ctx.door === 'desktop' ? ctx.sender?.id : ctx.audienceId;
      if (id === undefined) return;
      const sessionId = typeof payload?.sessionId === 'string' && payload.sessionId.length <= 256 ? payload.sessionId : null;
      need('presence')(ctx.door === 'desktop' ? 'desktop' : 'remote', id, { sessionId, front: payload?.front === true, input: payload?.input === true, hello: payload?.hello === true });
    },
  }),
  defineChannel({
    name: IPC.REMOTE_ATTENTION_CHANGED, kind: 'on', desktopOnly: true,
    handler: (payload) => need('attentionChanged')(payload),
  }),
];
