import type { OfficeBridge } from '../shared/office-types';
import { plainMessage } from './utils/ipc-error';

type Office = Pick<OfficeBridge, 'open' | 'status' | 'invoke' | 'close' | 'onChanged'>;
type Changed = Parameters<NonNullable<OfficeBridge['onChanged']>>[0];
interface Doc { path: string; /** The computer's token for it now; the editor keeps the one it opened with. */ now: string; again: Promise<void> | null;
  /** The token whose session holds bytes this editor handed over. */ gave?: string; resumed?: boolean;
  /** Editors here on this token: the computer counts them as one, so only the last to close may end it. */ held?: number;
  /** The copy the person has been told about. */ told?: string;
  /** A new session asked to go on from `now`, its answer not in yet. */ next?: string; gone?: boolean }

const RETRY_MS = 1_500;
const OPEN_TRIES_MS = 120_000;
/** A remote message may be 50 MB, and past that the connection drops. Base64 characters. */
const MOST_OPENED = 35_000_000;
const MOST_SAVED = 45_000_000;

export const lostConnection = (e: unknown): boolean => (e as { outcomeUnknown?: unknown })?.outcomeUnknown === true || /connection|not connected|disconnected|timed out|timeout/i.test(String((e as Error)?.message ?? ''));

/** Office on the computer this screen is paired with. The editor's address names that computer, never the page: the phone
 *  apps' own page is not served by it. The computer ends a phone's documents once it has been away a while, or when it
 *  restarts; an editor still open here is given a new session, so what was typed can still be saved, and is then opened
 *  afresh: its pictures and its recovery journal belong to the old session. */
export function officeAtHost(office: Office, hostname: () => string, pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Required<Office> {
  const at = (port: number) => `http://${hostname()}:${port}`;
  const docs = new Map<string, Doc>();
  let opening = 0;
  const listeners = new Set<Changed>();

  /** `note` runs before a waiting close may look again. */
  const openAtHost = async (path: string, note: (token: string) => void = () => {}) => {
    const until = Date.now() + OPEN_TRIES_MS;
    opening += 1;
    try {
      // The computer counts one editor per file for a phone, so asking twice is safe.
      for (;;) {
        try { const r = await office.open(path); if (r.ok) note(r.token); return r; } catch (e) {
          if (!lostConnection(e) || Date.now() > until) throw e;
          await pause(RETRY_MS);
        }
      }
    } finally { opening -= 1; }
  };
  const closeAtHost = async (token: string) => {
    for (;;) {
      if (opening === 0) {
        if ([...docs.values()].some((d) => d.now === token)) return; // opened again since
        try { await office.close(token); return; } catch (e) { if (!lostConnection(e)) throw e; }
      }
      await pause(RETRY_MS);
    }
  };
  const resume = async (d: Doc) => {
    const r = await openAtHost(d.path);
    if (!r.ok) throw new Error(r.message);
    if (r.token === d.now) return; // still open there: the refusal meant something else
    d.next = r.token;
    try { await office.invoke(r.token, 'open_file', { resume: d.now }); } catch (e) {
      if (!lostConnection(e)) void closeAtHost(r.token); // else the file stays locked by a session nothing uses
      throw e;
    }
    d.now = r.token;
    d.next = undefined;
    d.resumed = true;
    if (d.gone) void closeAtHost(r.token);
  };

  return {
    open: async (path) => {
      const r = await openAtHost(path, (token) => { const d = docs.get(token); if (d) d.held = (d.held ?? 1) + 1; else docs.set(token, { path, now: token, again: null }); });
      if (!r.ok || !r.phone) return r;
      const origin = at(r.phone.port);
      return { ...r, origin, page: `${origin}${r.phone.base}/index.html?k=${r.phone.key}` };
    },
    status: async (projectRoot) => {
      const s = await office.status(projectRoot);
      return s.phone ? { ...s, editorOrigin: `${at(s.phone.port)}${s.phone.base}` } : s;
    },
    invoke: async (token, cmd, args) => {
      const d = docs.get(token);
      if (!d) return office.invoke(token, cmd, args);
      const data = (args as { data?: unknown } | null)?.data;
      if (cmd === 'write_editor_bin' && typeof data === 'string' && data.length > MOST_SAVED) throw new Error('This document has grown too large to save from your phone.');
      const ask = async () => {
        // A new session holds the file as it is on disk: saving that would report typing saved that is not.
        if (cmd === 'save_file' && d.resumed && d.gave !== d.now) throw new Error('Your computer had closed this file, so Office is saving it again. Your changes are still here.');
        const used = d.now;
        const answer = await office.invoke(used, cmd, args);
        if (cmd === 'write_editor_bin') d.gave = used;
        const copiedAs = cmd === 'save_file' ? /^copy:(.+)$/.exec(String(answer))?.[1] : undefined;
        if (cmd === 'save_file' && (d.resumed || copiedAs !== undefined)) {
          const news = copiedAs !== undefined && copiedAs !== d.told; d.told = copiedAs;
          if (news) for (const cb of listeners) cb({ path: d.path, token, copiedAs });
          // Said after every save until it happens: an editor with newer typing does not open afresh.
          void pause(RETRY_MS).then(() => { if (docs.get(token) === d) for (const cb of listeners) cb({ path: d.path, token, outside: true, renewed: !copiedAs }); });
          return 'ok';
        }
        if (cmd === 'open_file' && typeof answer === 'string' && answer.length > MOST_OPENED) throw new Error('This file is too large to edit on your phone. Open it on your computer.');
        return answer;
      };
      const used = d.now;
      try { return await ask(); } catch (e) {
        if (plainMessage(e) !== 'refused') throw e;
        if (d.now === used) await (d.again ??= resume(d).finally(() => { d.again = null; }));
        if (d.now === used) throw e;
        return ask();
      }
    },
    close: async (token) => {
      const d = docs.get(token);
      if (d && (d.held ?? 1) > 1) { d.held! -= 1; return; }
      if (d) { d.gone = true; docs.delete(token); }
      await closeAtHost(d?.now ?? token);
      if (d?.next) await closeAtHost(d.next);
    },
    onChanged: (cb: Changed) => {
      listeners.add(cb);
      const off = office.onChanged?.((p) => {
        const known = [...docs].find(([, d]) => d.now === p.token)?.[0];
        cb({ ...p, token: known ?? p.token });
      });
      return () => { listeners.delete(cb); off?.(); };
    },
  };
}
