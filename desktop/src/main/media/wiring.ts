// Builds the media machinery once (runner, ask book, chat keys, ledger) and answers media:answer / info / read.
import { registerPrefRows, keptIn } from '../synced-prefs/bus';
import { readAloudSpeedRow } from '../synced-prefs/rows';
import { SPEED_DEFAULT } from '../../shared/tts-types';
import { promises as fs, constants as fsConstants } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MediaJobFact, MediaAnswerRequest, MediaAnswerResult, MediaAskFact, MediaFileActionResult, MediaInfoResult, MediaReadResult } from '../../shared/media-types';
import { MediaAsks } from './ask';
import { ChatKeys } from './chat-keys';
import { OpenRouterImageModels } from './catalog';
import { MediaLedger, type FileRecord } from './ledger';
import { writeLabel } from './label';
import { MediaPrefsStore } from './prefs';
import { MediaRunner, type FullAutoInput } from './runner';
import { MediaJobs, type VideoFileExtras } from './jobs';
import { downloadVideo, pollVideo, startVideo } from './providers/video';
import * as google from './providers/google';
import * as openai from './providers/openai';
import * as openrouter from './providers/openrouter';
import { makeSound } from './providers/sound';
import { CloudReadAloud } from './read-aloud';

/** Largest made file handed to a window or phone. */
const MEDIA_READ_MAX_BYTES = 40 * 1024 * 1024;
export const MEDIA_READ_REMOTE_MAX_BYTES = 10 * 1024 * 1024;

export interface MediaSupportDeps {
  registry: { rowsOfType(type: any): any[]; keyForRow(id: string): Promise<string | undefined>; savedKey(id: string): Promise<string | undefined> };
  records: { facts(id: string): { permissionMode: string | null; humanUserUuid?: string } | null; hookPermissionModeOf(id: string): string | null };
  publishAsk: (sessionId: string, ask: MediaAskFact | null) => void;
  publishJobs: (sessionId: string, jobs: MediaJobFact[]) => void;
  /** Is this session's id also its conversation's lasting id? (chat-keys.ts) */
  ownsLastingId: (sessionId: string) => boolean;
  isClaude: (sessionId: string) => boolean;
  log: (level: 'INFO' | 'WARN', msg: string, data?: unknown) => void;
  /** Injected so media never imports electron (os-actions.ts). */
  os: {
    /** '' on success, else an error string. */
    open(file: string): Promise<string>;
    reveal(file: string): void;
    /** Undefined when cancelled. `parent` is the calling window's web contents. */
    pickSavePath(defaultName: string, parent?: unknown): Promise<string | undefined>;
  };
  /** Test seams. */
  ledger?: MediaLedger;
  homeDir?: string;
}

export interface MediaSupport {
  runner: MediaRunner;
  /** Read aloud through a paid cloud voice (card 267 task 9). */
  readAloud: CloudReadAloud;
  prefs: MediaPrefsStore;
  asks: MediaAsks;
  ledger: MediaLedger;
  chatKeys: ChatKeys;
  jobs: MediaJobs;
  /** A chat opened or resumed. */
  republishJobs(sessionId: string): void;
  stopVideo(sessionId: string, mediaId: string): Promise<MediaFileActionResult>;
  answer(req: MediaAnswerRequest): MediaAnswerResult;
  info(sessionId: string, mediaId: string): Promise<MediaInfoResult>;
  read(sessionId: string, mediaId: string, opts?: { remote?: boolean }): Promise<MediaReadResult>;
  openFile(sessionId: string, mediaId: string): Promise<MediaFileActionResult>;
  revealFile(sessionId: string, mediaId: string): Promise<MediaFileActionResult>;
  saveAs(sessionId: string, mediaId: string, parent?: unknown): Promise<MediaFileActionResult>;
  clearUnconfirmed(sessionId: string, chargeId: string): Promise<MediaFileActionResult>;
}

export function createMediaSupport(d: MediaSupportDeps): MediaSupport {
  const ledger = d.ledger ?? new MediaLedger();
  // The record loads at startup (calls refuse until then); the poller starts after it, since orphan videos live there.
  const jobs: MediaJobs = new MediaJobs({
    ledger, keyForRow: (id) => d.registry.savedKey(id), video: { pollVideo, downloadVideo }, writeLabel, log: d.log,
    publish: (chatKey, facts) => { for (const sid of chatKeys.sessionsOf(chatKey)) d.publishJobs(sid, facts); },
  });
  void ledger.init().then(() => jobs.adopt()).catch((e) => d.log('WARN', 'media: spending record not loaded', { error: String(e) }));
  const asks = new MediaAsks({ publish: d.publishAsk });
  // chatKeys is declared below; the publisher above only runs later, from the poller.
  const chatKeys = new ChatKeys({ ledger, ownsLastingId: d.ownsLastingId, warn: (m, data) => d.log('WARN', m, data) });
  const prefs = new MediaPrefsStore();
  registerPrefRows(...keptIn(() => prefs.file, readAloudSpeedRow(prefs, SPEED_DEFAULT)));
  const runner = new MediaRunner({
    ledger, asks, prefs, chatKeyOf: (id) => chatKeys.keyOf(id), registry: d.registry as any,
    orModels: new OpenRouterImageModels(),
    session: {
      fullAutoInput: (id): FullAutoInput => ({ isClaude: d.isClaude(id), mode: d.records.facts(id)?.permissionMode ?? null, hookMode: d.records.hookPermissionModeOf(id) }),
      humanUserUuid: (id) => d.records.facts(id)?.humanUserUuid,
    },
    providers: { google, openai, openrouter }, writeLabel, video: { startVideo }, sound: makeSound, jobs, homeDir: d.homeDir ?? os.homedir(), log: d.log,
  });

  const readAloud = new CloudReadAloud({ runner, ledger, registry: d.registry as any, sound: makeSound, chatKeyOf: (id) => chatKeys.keyOf(id), log: d.log });

  /** Security: the chat key comes from the session id; a screen never names a path or a chat. */
  function recordFor(sessionId: string, mediaId: string): { rec: FileRecord } | { error: string } {
    if (typeof sessionId !== 'string' || typeof mediaId !== 'string' || !/^m_[0-9a-f]{8,}$/.test(mediaId)) return { error: 'no such file' };
    const key = chatKeys.keyOf(sessionId);
    const rec = ledger.fileInfo(mediaId);
    if (!rec || !key || rec.chatKey !== key) return { error: 'no such file' };
    return { rec };
  }
  /** Only if the path still IS itself (a swapped-in symlink fails). */
  async function resolve(rec: FileRecord): Promise<{ size: number } | null> {
    try {
      const real = await fs.realpath(rec.path);
      if (real !== rec.path) return null;
      const st = await fs.stat(real);
      return st.isFile() ? { size: st.size } : null;
    } catch { return null; }
  }

  /** The path never leaves main. */
  async function livePath(sessionId: string, mediaId: string): Promise<{ file: string; name: string } | { error: string }> {
    const r = recordFor(sessionId, mediaId);
    if ('error' in r) return { error: r.error };
    if (!(await resolve(r.rec))) return { error: 'not on this computer' };
    return { file: r.rec.path, name: r.rec.name ?? path.basename(r.rec.path) };
  }

  return {
    runner, readAloud, prefs, asks, ledger, chatKeys, jobs,
    republishJobs(sessionId) { const k = chatKeys.keyOf(sessionId); if (k) jobs.republish(k); },
    async stopVideo(sessionId, mediaId) {
      const key = typeof sessionId === 'string' ? chatKeys.keyOf(sessionId) : null;
      // A screen can only stop its own chat's video.
      return key && typeof mediaId === 'string' && (await jobs.stop(key, mediaId)) ? { ok: true } : { ok: false, error: 'no such video' };
    },
    answer: (req) => asks.answer(req),
    async info(sessionId, mediaId) {
      // A video still being made is only in the job list.
      const key = typeof sessionId === 'string' ? chatKeys.keyOf(sessionId) : null;
      if (key && jobs.factsFor(key).some((f) => f.mediaId === mediaId && f.state === 'making')) return { ok: true, info: { mediaId, kind: 'video', name: '', jobState: 'making', onThisComputer: false } };
      const r = recordFor(sessionId, mediaId);
      if ('error' in r) return { ok: false, error: r.error };
      const f = await resolve(r.rec);
      const { rec } = r;
      const v = rec as FileRecord & VideoFileExtras;
      // A video that never arrived has a row with no path.
      if (v.jobState) return { ok: true, info: { mediaId, kind: 'video', name: rec.name ?? '', maker: rec.maker, jobState: v.jobState, jobReason: v.jobReason, chargeId: v.chargeId, service: v.service, jobDetail: v.jobDetail, onThisComputer: false } };
      return { ok: true, info: {
        ...(v.durationSec !== undefined ? { durationSec: v.durationSec } : {}),
        mediaId, kind: rec.kind, name: rec.name ?? path.basename(rec.path), maker: rec.maker, costUsd: rec.costUsd, costComputed: rec.costComputed, ...(rec.costApproximate ? { costApproximate: true } : {}),
        madeAt: rec.madeAt, width: rec.width, height: rec.height, mime: rec.mime, onThisComputer: !!f, ...(f ? { sizeBytes: f.size } : {}),
      } };
    },
    async openFile(sessionId, mediaId) {
      const f = await livePath(sessionId, mediaId);
      if ('error' in f) return { ok: false, error: f.error };
      const failed = await d.os.open(f.file).catch((e) => String(e));
      return failed ? { ok: false, error: 'could not open it' } : { ok: true };
    },
    async revealFile(sessionId, mediaId) {
      const f = await livePath(sessionId, mediaId);
      if ('error' in f) return { ok: false, error: f.error };
      try { d.os.reveal(f.file); return { ok: true }; } catch { return { ok: false, error: 'could not show it' }; }
    },
    async saveAs(sessionId, mediaId, parent) {
      const f = await livePath(sessionId, mediaId);
      if ('error' in f) return { ok: false, error: f.error };
      try {
        const dest = await d.os.pickSavePath(f.name, parent);
        if (!dest) return { ok: true, canceled: true };
        // copyFile: never the whole file in memory.
        await fs.copyFile(f.file, dest);
        return { ok: true };
      } catch { return { ok: false, error: 'could not save it' }; }
    },
    async clearUnconfirmed(sessionId, chargeId) {
      const key = typeof sessionId === 'string' ? chatKeys.keyOf(sessionId) : null;
      if (!key || typeof chargeId !== 'string' || !/^ch_[0-9a-f-]{8,}$/.test(chargeId)) return { ok: false, error: 'no such charge' };
      // A screen can only clear its own chat's charge.
      try { await ledger.clearUnconfirmed(key, chargeId); return { ok: true }; } catch { return { ok: false, error: 'no such charge' }; }
    },
    async read(sessionId, mediaId, opts) {
      const r = recordFor(sessionId, mediaId);
      if ('error' in r) return { ok: false, error: r.error };
      const cap = opts?.remote ? MEDIA_READ_REMOTE_MAX_BYTES : MEDIA_READ_MAX_BYTES;
      // One handle, so the file cannot be swapped or grown between check and read. O_NOFOLLOW and realpath refuse symlinks.
      let h: Awaited<ReturnType<typeof fs.open>> | null = null;
      try {
        const real = await fs.realpath(r.rec.path);
        if (real !== r.rec.path) return { ok: false, error: 'not on this computer' };
        h = await fs.open(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
        const st = await h.stat();
        if (!st.isFile()) return { ok: false, error: 'not on this computer' };
        if (st.size > cap) return { ok: false, error: 'too large to send here' };
        // At most cap + 1 bytes.
        const buf = Buffer.alloc(Math.min(st.size, cap) + 1);
        const { bytesRead } = await h.read(buf, 0, buf.length, 0);
        if (bytesRead > cap || bytesRead > st.size) return { ok: false, error: 'too large to send here' };
        const mime = r.rec.mime ?? 'application/octet-stream';
        // Raw bytes, not base64: building a huge string would block main. The remote door sends a binary frame.
        return { ok: true, mime, bytes: new Uint8Array(buf.buffer, buf.byteOffset, bytesRead), sizeBytes: bytesRead };
      } catch { return { ok: false, error: 'not on this computer' }; }
      finally { await h?.close().catch(() => {}); } // benign: closing a file handle we are done with
    },
  };
}
