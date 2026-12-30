// What goes inside the live frames of "copy this chat's project to this device" (the group `mesh.fetch`). Pure: every parser returns plain values or throws
// MeshCryptoError('malformed') (via `guard`), so hostile bytes never escape as a raw error. Every size has a ceiling BEFORE anything is allocated from it, unknown fields are refused,
// and a number in a body schedules work and proves nothing.
//
// WHY live frames and not the durable `files.bundle-chunk` lane (design 2.8, 5.7: "A first full download comes straight from a device that has the project and is on"): a durable
// frame is HELD by the relay until the other device takes it, so a whole project would sit on the relay. A live frame is passed on to the device that is connected right now and
// stored nowhere (link.sendLive), and the downloading device asks for each piece itself (`fetch.get`), so the flow is paced by the receiver and a lost piece is simply asked for again.
import { PIECE_SIZES } from '../bulk-pace';
import { CborValue, asArray, asBytes, asMap, asText, asUint } from '../crypto/cbor';
import { guard } from '../crypto/errors';

export const GROUP_FETCH = 'mesh.fetch';
export const KIND_FETCH_PROBE = 'fetch.probe';
export const KIND_FETCH_INFO = 'fetch.info';
export const KIND_FETCH_BEGIN = 'fetch.begin';
export const KIND_FETCH_HEAD = 'fetch.head';
export const KIND_FETCH_GET = 'fetch.get';
export const KIND_FETCH_CHUNK = 'fetch.chunk';
export const KIND_FETCH_END = 'fetch.end';
// WHY (slow holders): a holder that is still working out an answer tells the asker so each time the question is repeated, so the asker keeps waiting instead of giving up on a phone or a big project. Older builds ignore the kind.
export const KIND_FETCH_WORKING = 'fetch.working';
/** A chat's side files (mesh/side-files): "what is beside this chat?" (no `want`) or "send these". Answered with the same head / pieces / end as a project copy. */
export const KIND_FETCH_SIDE = 'fetch.side';
/** A device asks which projects another shares (mesh/other-projects.ts, super-host-projects.ts), and the answer. */
export const KIND_FETCH_LIST = 'fetch.list';
export const KIND_FETCH_LISTED = 'fetch.listed';
export const FETCH_KINDS: ReadonlySet<string> = new Set([KIND_FETCH_PROBE, KIND_FETCH_INFO, KIND_FETCH_BEGIN, KIND_FETCH_HEAD, KIND_FETCH_GET, KIND_FETCH_CHUNK, KIND_FETCH_END, KIND_FETCH_WORKING, KIND_FETCH_SIDE, KIND_FETCH_LIST, KIND_FETCH_LISTED]);

/** The piece size a copy asks for (768 KiB, owner-approved: three times the bytes per relay message, the relay's budget being counted in messages). */
export const FETCH_CHUNK_BYTES = 768 * 1024;
/** The most a holder honours: whatever size is asked is clamped to this, so a sealed frame stays under the relay's 1 MiB with headroom. */
export const FETCH_CHUNK_MAX = 768 * 1024;
/** The most a copy may be in bytes (the bundle). Above this the person is told `too-large` with the numbers before anything is sent. WHY a ceiling at all: the count of pieces is read from a stranger's frame. */
/** How long a copy job is taken up again (fetcher.ts). Past it nobody can still be collecting what was prepared for it (fetch.ts). */
export const COPY_JOB_MAX_AGE_MS = 7 * 24 * 3600_000;
export const FETCH_MAX_BYTES = 32 * 1024 * 1024 * 1024;
export const MAX_PARTS = Math.ceil(FETCH_MAX_BYTES / PIECE_SIZES[0]);   // the most pieces an index can name

const ID = /^[A-Za-z0-9]{8,64}$/;
const PROJECT = /^[A-Za-z0-9_.:-]{1,64}$/;
const CHAT = /^[A-Za-z0-9._:-]{1,200}$/;
const SHA1 = /^[0-9a-f]{40}$/;
const text = (v: unknown, what: string, re: RegExp, max: number): string => { const s = asText(v, what, max); if (!re.test(s)) throw new RangeError(what); return s; };

/** Why a device that is asked says no. Letters and dashes only. */
// WHY 'secret-in-history' is still listed: this device no longer refuses for it (a copy behaves like continuous sync), but an OLDER holder still sends it and the answer must parse
const HOLDER_REFUSALS = ['no-such-chat', 'no-project', 'not-shared', 'unsafe-files', 'secret-in-history', 'busy', 'too-large', 'no-room', 'cannot-share', 'error'] as const;
export type HolderRefusal = (typeof HOLDER_REFUSALS)[number];
/** WHY a machine reason under `cannot-share`: the other device's screen must say what is true (a system folder, a drive's top, the older sync...) and not a guess. The list is closed: an unknown word is refused. */
export const CANNOT_SHARE_WHY = ['system-location', 'other-users-home', 'top-of-drive', 'home-or-general-folder', 'app-data', 'hidden-location', 'contains-other-projects', 'overlaps-shared-project', 'linked-folder', 'old-sync', 'no-local-chat', 'folder-missing', 'not-a-project-folder', 'stopped'] as const;
export type CannotShareWhy = (typeof CANNOT_SHARE_WHY)[number];
const whyOf = (v: unknown): CannotShareWhy => { const s = asText(v, 'why', 32); if (!(CANNOT_SHARE_WHY as readonly string[]).includes(s)) throw new RangeError('why'); return s as CannotShareWhy; };
const refusal = (v: unknown): HolderRefusal => { const s = asText(v, 'reason', 32); if (!(HOLDER_REFUSALS as readonly string[]).includes(s)) throw new RangeError('reason'); return s as HolderRefusal; };

// ---- ask: "which projects do you share?" ------------------------------------------------------------------------------------------
export interface ListedProject { id: string; name: string; /** where it is on the holder */ folder: string; /** when the holder last used it (ms) */ used?: number; /** the numbers on the holder's own row; `more`: there are more files than were counted */ files?: number; more?: true; chats?: number }
const MAX_LISTED = 200;
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
export const listBody = (b: { id: string }): CborValue => ({ id: b.id });
export function parseListBody(body: unknown): { id: string } {
  return guard(() => { const m = asMap(body, 'list'); return { id: text(m.id, 'id', ID, 64) }; }) as { id: string };
}
export const listedBody = (b: { id: string; projects: ListedProject[] }): CborValue => ({ id: b.id, projects: b.projects.slice(0, MAX_LISTED).map((p) => ({ i: p.id, n: p.name, f: p.folder, ...(p.used ? { u: p.used } : {}), ...(p.files === undefined ? {} : { c: p.files }), ...(p.more ? { m: 1 } : {}), ...(p.chats === undefined ? {} : { h: p.chats }) })) });
export function parseListedBody(body: unknown): { id: string; projects: ListedProject[] } {
  return guard(() => {
    const m = asMap(body, 'listed'); 
    const projects = asArray(m.projects, 'projects', MAX_LISTED).map((e) => {
      const p = asMap(e, 'project'); 
      return { id: text(p.i, 'id', PROJECT, 64), name: asText(p.n, 'name', 255), folder: asText(p.f, 'folder', 4096), ...(Number.isSafeInteger(p.u) && (p.u as number) > 0 ? { used: p.u as number } : {}), ...(isCount(p.c) ? { files: p.c, ...(p.m === 1 ? { more: true as const } : {}) } : {}), ...(isCount(p.h) ? { chats: p.h } : {}) };
    });
    return { id: text(m.id, 'id', ID, 64), projects };
  }) as { id: string; projects: ListedProject[] };
}

// ---- ask: "do you have this chat's project?" ------------------------------------------------------------------------------------
export interface ProbeBody { id: string; chat: string }
export const probeBody = (b: ProbeBody): CborValue => ({ id: b.id, chat: b.chat });
export function parseProbeBody(body: unknown): ProbeBody {
  return guard(() => { const m = asMap(body, 'probe'); return { id: text(m.id, 'id', ID, 64), chat: text(m.chat, 'chat', CHAT, 200) }; }) as ProbeBody;
}

/** One thing that stays behind and why. `why`: never-sync = a secrets file, generated = a generated or huge folder, over-cap = a file over the size limit. */
const STAY_WHY = ['never-sync', 'generated', 'over-cap'] as const;
type StayWhy = (typeof STAY_WHY)[number];
export interface Stay { path: string; why: StayWhy }

export interface InfoBody {
  id: string; ok: boolean; reason?: HolderRefusal; /** with `cannot-share`: why (closed list) */ why?: CannotShareWhy;
  /** the project's stable id, the name of the folder on the sender, where that folder is and the sender's home folder (so the receiver can put it at the same place relative to its own home) */
  project?: string; name?: string; folder?: string; home?: string;
  tip?: string; files?: number; bytes?: number; historyBytes?: number; /** the large files, which follow the copy */ largeBytes?: number;
  stays?: Stay[]; staysTotal?: number;
  /** true when the search for things that stay behind was stopped early (time or size), so the list may be longer than shown */
  staysCut?: boolean;
  /** The numbers are an estimate (the project is not shared on that device yet, so its history is guessed from its files): the receiver never refuses on them alone. */
  approx?: boolean;
  /** The project is already shared on that device (a device that has it shared is preferred when several have it). */
  shared?: boolean;
  /** Claude Code on the answering device trusts the project's folder (absent from an older app). */ trusted?: boolean;
}
const MAX_STAYS = 100;
export const infoBody = (b: InfoBody): CborValue => ({
  id: b.id, ok: b.ok, ...(b.reason ? { reason: b.reason } : {}), ...(b.why ? { why: b.why } : {}),
  ...(b.ok ? { project: b.project!, name: b.name!, folder: b.folder!, home: b.home!, tip: b.tip!, files: b.files!, bytes: b.bytes!, ...(b.largeBytes ? { largeBytes: b.largeBytes } : {}), historyBytes: b.historyBytes!, stays: (b.stays ?? []).map((s) => ({ p: s.path, w: s.why })), staysTotal: b.staysTotal ?? 0, staysCut: b.staysCut === true, ...(b.approx ? { approx: true } : {}), ...(b.shared ? { shared: true } : {}), ...(b.trusted ? { trusted: true } : {}) } : {}),
});
export function parseInfoBody(body: unknown): InfoBody {
  return guard(() => {
    const m = asMap(body, 'info'); 
    if (typeof m.ok !== 'boolean') throw new RangeError('ok');
    const id = text(m.id, 'id', ID, 64);
    if (!m.ok) return { id, ok: false, reason: refusal(m.reason), ...(m.why !== undefined ? { why: whyOf(m.why) } : {}) };
    const stays = asArray(m.stays, 'stays', MAX_STAYS).flatMap((e) => {
      const s = asMap(e, 'stay');
      const why = asText(s.w, 'why', 16); if (!(STAY_WHY as readonly string[]).includes(why)) return [];   // a reason a newer build added: that line only
      return [{ path: asText(s.p, 'path', 1024), why: why as StayWhy }];
    });
    return {
      id, ok: true, project: text(m.project, 'project', PROJECT, 64), name: asText(m.name, 'name', 255), folder: asText(m.folder, 'folder', 4096), home: asText(m.home, 'home', 4096), tip: text(m.tip, 'tip', SHA1, 40),
      files: asUint(m.files, 'files', 1 << 30), bytes: asUint(m.bytes, 'bytes'), ...(m.largeBytes !== undefined ? { largeBytes: asUint(m.largeBytes, 'largeBytes') } : {}), historyBytes: asUint(m.historyBytes, 'historyBytes'), stays, staysTotal: asUint(m.staysTotal, 'staysTotal', 1 << 30), staysCut: m.staysCut === true, approx: m.approx === true, shared: m.shared === true, ...(m.trusted === true ? { trusted: true as const } : {}),
    };
  }) as InfoBody;
}

// ---- begin: "send it" and the answer ---------------------------------------------------------------------------------------------------
/** `repo`: the second step of a first copy. Not the project's files (those arrive through the carrier) but the project's OWN git repository (its commits and branches), cut once as a bundle. */
export interface BeginBody { id: string; project: string; chat: string; repo?: boolean; /** with `repo`: the tip of the project's files history the asker already holds; objects reachable from it are not sent again */ have?: string }
export const beginBody = (b: BeginBody): CborValue => ({ id: b.id, project: b.project, chat: b.chat, ...(b.repo ? { repo: true } : {}), ...(b.repo && b.have ? { have: b.have } : {}) });
export function parseBeginBody(body: unknown): BeginBody {
  return guard(() => { const m = asMap(body, 'begin'); return { id: text(m.id, 'id', ID, 64), project: text(m.project, 'project', PROJECT, 64), chat: text(m.chat, 'chat', CHAT, 200), ...(m.repo === true ? { repo: true } : {}), ...(m.repo === true && m.have !== undefined ? { have: text(m.have, 'have', /^[0-9a-f]{40}$/, 40) } : {}) }; }) as BeginBody;
}
/** The prepared copy: how many bytes in all, its SHA-256 (the receiver checks the assembled file against it), the head it holds and how many commits. */
export interface HeadBody { id: string; ok: boolean; reason?: HolderRefusal; why?: CannotShareWhy; /** with `no-room`: the bytes the holder needed and had free */ need?: number; free?: number; total?: number; sha?: Buffer; tip?: string; count?: number }
export const headBody = (b: HeadBody): CborValue => ({ id: b.id, ok: b.ok, ...(b.reason ? { reason: b.reason } : {}), ...(b.why ? { why: b.why } : {}), ...(b.need !== undefined ? { need: b.need } : {}), ...(b.free !== undefined ? { free: b.free } : {}), ...(b.ok ? { total: b.total!, sha: b.sha!, tip: b.tip!, count: b.count! } : {}) });
export function parseHeadBody(body: unknown): HeadBody {
  return guard(() => {
    const m = asMap(body, 'head'); 
    if (typeof m.ok !== 'boolean') throw new RangeError('ok');
    const id = text(m.id, 'id', ID, 64);
    if (!m.ok) return { id, ok: false, reason: refusal(m.reason), ...(m.why !== undefined ? { why: whyOf(m.why) } : {}), ...(m.need !== undefined ? { need: asUint(m.need, 'need', Number.MAX_SAFE_INTEGER) } : {}), ...(m.free !== undefined ? { free: asUint(m.free, 'free', Number.MAX_SAFE_INTEGER) } : {}) };
    return { id, ok: true, total: asUint(m.total, 'total', FETCH_MAX_BYTES), sha: asBytes(m.sha, 'sha', 32), tip: text(m.tip, 'tip', SHA1, 40), count: asUint(m.count, 'count', 1 << 28) };
  }) as HeadBody;
}

// ---- side files ----------------------------------------------------------------------------------------------------------------------
/** One wanted file: its key (side-files/list.ts), how many bytes of it the asker already holds, and their SHA-256 (hex): the holder sends only the rest when its file begins with exactly those. */
export interface SideWant { key: string; have: number; sha: string }
export interface SideBody { id: string; chat: string; want?: SideWant[] }
export const MAX_SIDE_WANTS = 2000;
export const sideBody = (b: SideBody): CborValue => ({ id: b.id, chat: b.chat, ...(b.want ? { want: b.want.map((w) => [w.key, w.have, w.sha]) } : {}) });
export function parseSideBody(body: unknown): SideBody {
  return guard(() => {
    const m = asMap(body, 'side'); 
    const want = m.want === undefined ? undefined : asArray(m.want, 'want', MAX_SIDE_WANTS).map((e) => { const [k, h, s] = asArray(e, 'want', 3); return { key: asText(k, 'key', 1024), have: asUint(h, 'have'), sha: text(s, 'sha', /^([0-9a-f]{64})?$/, 64) }; });
    return { id: text(m.id, 'id', ID, 64), chat: text(m.chat, 'chat', CHAT, 200), ...(want ? { want } : {}) };
  }) as SideBody;
}

// ---- get / chunk / end ------------------------------------------------------------------------------------------------------------
/** `size`: the piece size the asker counts `index` in. The holder honours it up to FETCH_CHUNK_MAX. */
export interface GetBody { id: string; index: number; size: number }
export const getBody = (b: GetBody): CborValue => ({ id: b.id, index: b.index, size: b.size });
export function parseGetBody(body: unknown): GetBody {
  return guard(() => { const m = asMap(body, 'get'); return { id: text(m.id, 'id', ID, 64), index: asUint(m.index, 'index', MAX_PARTS), size: asUint(m.size, 'size', FETCH_CHUNK_MAX) }; }) as GetBody;
}
export interface ChunkBody { id: string; index: number; bytes: Buffer }
export const chunkBody = (b: ChunkBody): CborValue => ({ id: b.id, index: b.index, bytes: b.bytes });
export function parseChunkBody(body: unknown): ChunkBody {
  return guard(() => {
    const m = asMap(body, 'chunk'); 
    const bytes = asBytes(m.bytes, 'bytes'); if (bytes.length === 0 || bytes.length > FETCH_CHUNK_MAX) throw new RangeError('chunk size');
    return { id: text(m.id, 'id', ID, 64), index: asUint(m.index, 'index', MAX_PARTS), bytes };
  }) as ChunkBody;
}
export interface WorkingBody { id: string }
export const workingBody = (b: WorkingBody): CborValue => ({ id: b.id });
export function parseWorkingBody(body: unknown): WorkingBody {
  return guard(() => { const m = asMap(body, 'working'); return { id: text(m.id, 'id', ID, 64) }; }) as WorkingBody;
}
export interface EndBody { id: string }
export const endBody = (b: EndBody): CborValue => ({ id: b.id });
export function parseEndBody(body: unknown): EndBody {
  return guard(() => { const m = asMap(body, 'end'); return { id: text(m.id, 'id', ID, 64) }; }) as EndBody;
}
