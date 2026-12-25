// Office's channels (office:*). A paired phone may open, edit and close a file; the rest are desktop windows only. The office modules keep their logic and register on
// `officeIpc` below (main.ts hands it to them); each table entry forwards its payload as positional
// arguments. A channel is declared only here, and no module registers with Electron itself.
import { defineChannel, type MainChannelDef } from './channel-def';
import { IPC } from '../../shared/backend-contract';
import type { MainChannelCtx } from './channel-def';
import { isPhoneDeniedFile } from '../phone-read-deny';

type Listener = (event: { sender: any }, ...args: any[]) => unknown;
const handlers = new Map<string, Listener>();
const listeners = new Map<string, Set<Listener>>();

/** Without this a module could register a channel the table never declared (no types, phone refusal
 *  or preload entry) and the guard test would not see it. */
function declared(channel: string, kind: 'handle' | 'on'): void {
  const def = officeChannels.find((d) => d.name === channel);
  if (!def || def.kind !== kind) throw new Error(`${channel} is not an Office '${kind}' channel in the table (main/ipc/office.ts).`);
}

/** The slice of ipcMain the Office modules use, kept in-process. */
export const officeIpc = {
  handle(channel: string, fn: Listener): void {
    declared(channel, 'handle');
    if (handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`);
    handlers.set(channel, fn);
  },
  removeHandler(channel: string): void { handlers.delete(channel); },
  on(channel: string, fn: Listener): void { declared(channel, 'on'); (listeners.get(channel) ?? listeners.set(channel, new Set()).get(channel)!).add(fn); },
  off(channel: string, fn: Listener): void { listeners.get(channel)?.delete(fn); },
};

/** Fails if asked before a module registered the channel. */
function ask(channel: string, event: { sender: unknown }, ...args: unknown[]): unknown {
  const fn = handlers.get(channel);
  if (!fn) return Promise.reject(new Error(`Office is not ready (${channel}).`));
  return fn(event as { sender: any }, ...args);
}
/** A fire-and-forget message from a window: every module that listens for it hears it. */
function tell(channel: string, event: { sender: unknown }, ...args: unknown[]): void {
  for (const l of [...(listeners.get(channel) ?? [])]) l(event as { sender: any }, ...args);
}

// A paired phone is a window of its own to the Office modules.
const from = (ctx: MainChannelCtx): { sender: unknown } => ({ sender: ctx.remote?.office?.().sender ?? ctx.sender });
/** These open a dialog on the computer, where a phone's owner cannot see it. */
const COMPUTER_ONLY = new Set(['open_dialog', 'save_dialog', 'save_file_as', 'print_document', 'save_editor_settings']);

export const officeChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.OFFICE_STATUS, kind: 'handle', handler: async ({ projectRoot }, ctx) => {
    const status = await ask(IPC.OFFICE_STATUS, from(ctx), projectRoot) as any;
    const at = ctx.remote?.office?.();
    if (!at) return status;
    // A phone has no Office page, so the computer's recent files are not its business.
    return { available: status?.available === true, recent: [], project: null, ...(status?.available ? { phone: await at.doors.ready() } : {}) };
  } }),
  defineChannel({ name: IPC.OFFICE_CREATE, kind: 'handle', desktopOnly: true, handler: ({ kind, projectRoot }, ctx) => ask(IPC.OFFICE_CREATE, { sender: ctx.sender }, kind, projectRoot) as any }),
  defineChannel({ name: IPC.OFFICE_PICK, kind: 'handle', desktopOnly: true, handler: (_p, ctx) => ask(IPC.OFFICE_PICK, { sender: ctx.sender }) as any }),
  defineChannel({ name: IPC.OFFICE_OPEN, kind: 'handle',
    remoteGuard: async (p) => (typeof p?.path !== 'string' || await isPhoneDeniedFile(p.path) ? { ok: false as const, message: 'This file is kept on your computer.' } : undefined),
    handler: async ({ path }, ctx) => {
      const opened = await ask(IPC.OFFICE_OPEN, from(ctx), path) as any;
      const at = ctx.remote?.office?.();
      if (!at || !opened?.ok) return opened;
      const phone = await at.doors.open({ token: opened.token, file: path, device: at.device, peer: at.peer });
      if (phone) return { ...opened, phone };
      await ask(IPC.OFFICE_CLOSE, from(ctx), opened.token);
      return { ok: false as const, message: 'Too many documents are open on your phone. Close one and try again.' };
    } }),
  defineChannel({ name: IPC.OFFICE_INVOKE, kind: 'handle', handler: ({ token, cmd, args }, ctx) => {
    if (ctx.remote && COMPUTER_ONLY.has(String(cmd))) { if (cmd === 'save_editor_settings') return null; throw new Error('This works only on your computer for now.'); }
    return ask(IPC.OFFICE_INVOKE, from(ctx), token, cmd, args);
  } }),
  defineChannel({ name: IPC.OFFICE_CLOSE, kind: 'handle', handler: ({ token }, ctx) => ask(IPC.OFFICE_CLOSE, from(ctx), token) as any }),
  defineChannel({ name: IPC.OFFICE_VERSIONS, kind: 'handle', desktopOnly: true, handler: ({ path }, ctx) => ask(IPC.OFFICE_VERSIONS, { sender: ctx.sender }, path) as any }),
  defineChannel({ name: IPC.OFFICE_RESTORE, kind: 'handle', desktopOnly: true, handler: ({ path, versionId }, ctx) => ask(IPC.OFFICE_RESTORE, { sender: ctx.sender }, path, versionId) as any }),
  defineChannel({ name: IPC.OFFICE_SAVE_COPY, kind: 'handle', desktopOnly: true, handler: ({ token, mode, data }, ctx) => ask(IPC.OFFICE_SAVE_COPY, { sender: ctx.sender }, token, mode, data) as any }),
  // Office Home's row actions.
  defineChannel({ name: IPC.OFFICE_RENAME, kind: 'handle', desktopOnly: true, handler: ({ path, newName }, ctx) => ask(IPC.OFFICE_RENAME, { sender: ctx.sender }, path, newName) as any }),
  defineChannel({ name: IPC.OFFICE_DUPLICATE, kind: 'handle', desktopOnly: true, handler: ({ path }, ctx) => ask(IPC.OFFICE_DUPLICATE, { sender: ctx.sender }, path) as any }),
  defineChannel({ name: IPC.OFFICE_FORGET_RECENT, kind: 'handle', desktopOnly: true, handler: ({ path }, ctx) => ask(IPC.OFFICE_FORGET_RECENT, { sender: ctx.sender }, path) as any }),
  // The window's answers to main's pushes. `on`: fire-and-forget, nothing comes back.
  defineChannel({ name: IPC.OFFICE_JOURNAL_DONE, kind: 'on', desktopOnly: true, handler: ({ id }, ctx) => tell(IPC.OFFICE_JOURNAL_DONE, { sender: ctx.sender }, id) }),
  defineChannel({ name: IPC.OFFICE_OTHER_UNSAVED, kind: 'on', desktopOnly: true, handler: ({ names }, ctx) => tell(IPC.OFFICE_OTHER_UNSAVED, { sender: ctx.sender }, names) }),
  defineChannel({ name: IPC.OFFICE_PROCEED, kind: 'on', desktopOnly: true, handler: (_p, ctx) => tell(IPC.OFFICE_PROCEED, { sender: ctx.sender }) }),
  defineChannel({ name: IPC.OFFICE_DISMISS, kind: 'on', desktopOnly: true, handler: (_p, ctx) => tell(IPC.OFFICE_DISMISS, { sender: ctx.sender }) }),
  defineChannel({ name: IPC.OFFICE_COMMENTS_ANSWER, kind: 'on', handler: ({ id, result, token }, ctx) => tell(IPC.OFFICE_COMMENTS_ANSWER, from(ctx), id, result, token) }),
  defineChannel({ name: IPC.OFFICE_COMMENTS_CHANGED, kind: 'on', handler: ({ token }, ctx) => tell(IPC.OFFICE_COMMENTS_CHANGED, from(ctx), token) }),
];
