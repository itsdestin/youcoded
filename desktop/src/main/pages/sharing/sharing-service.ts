// The pages-sharing service: the one place the pageshare:* channels call (pages sharing task 16, design 3).
//
// It only COMPOSES the modules built in tasks 1 to 15 (prepare, package, the two carriers, inspect, add, updates,
// the update chat) and holds the short-lived handles between a screen's calls. Everything outside this computer
// (GitHub, the marketplace, the Open and Save windows) arrives through `deps`, so the tests run with fakes.
//
// The rules enforced HERE, in main, because a screen can be bypassed by a crafted call from a phone:
//  - every handle (prepId, fileToken, inspectId) belongs to the window or phone that was given it; the owner comes
//    from the door, never from the request;
//  - no request carries a file path; the Open window runs here and hands back a token, a phone sends bytes;
//  - a page that was added from someone else is never published under its original id (that id is theirs);
//  - an answer is a plain sentence written here, never a transport error.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { GithubClient } from '../../github-client';
import type { AutomationSummary } from '../../../shared/automation-types';
import type { ProposalContext } from '../../../shared/propose-automation';
import type {
  PrepareAnswer, PublishAnswer, PackageBytesAnswer, SaveFileAnswer, ChooseFileAnswer, UploadAnswer, InspectAnswer, AddAnswer,
  UpdateApplyAnswer, UpdateChangedEntry, ShareStateAnswer, PageNotesAnswer, BrowseAnswer, ListingAnswer, KeepChangesAnswer, PageShareFailure, PublishWho, InspectRequestSource, AddMode, UpdateChoiceRequest, KeepChangesAction,
} from '../../../shared/page-share-types';
import { buildPackage } from './package-format';
import { prepareCopy, revalidateStaging, removeStaging, PrepareError, type PrepareResult } from './prepare-copy';
import type { ScanContext } from './content-scan';
import { askedItemViews } from './asked-items';
import { answerPageNotes, readPageNotes } from './page-notes';
import { readRecord, writeRecord, pageNotYours as notYours, nextShareVersion, versionSeed, type ShareRecord, type ShareState } from './share-record';
import { publishGist, deleteGist, readGistPackage, GistError, type GistDeps } from './carrier-gist';
import { publishPublic, lookAtSubmitted, mayRemovePrivateLink, RegistryError, type RegistryDeps, type PublicPublishResult } from './carrier-registry';
import { extractPRNumber } from '../../github-fork-publish';
import { CapabilityStore, inspect as inspectPackage, makeRawFetcher, listingPackageUrl, LISTING_MAX_BYTES, InspectError, type StagedInspection, type ListingRow } from './page-inspect';
import { addPage, slugify, AddError, type AddTarget } from './page-install';
import { UpdateChecker, isCopyChanged, type UpdateSubject } from './page-updates';
import { applyUpdate, readBase, type ApplyDeps } from './page-update-apply';
import { startKeepChanges, checkAfterTurn, acceptKeepChanges, putBackKeepChanges, pendingKeepChanges, type ChatDeps } from './page-update-chat';
import { buildPluginPage } from './page-parts';
import { makeGistChecker, makeListingReader } from './update-sources';
import { diskContentId } from './page-swap';
import type { PageCatalog } from './page-catalog';
import type { PageVersions } from '../page-versions';

/** Who is calling: the window or phone key from the door, whether it is a phone, and the window's own handle for dialogs. */
export interface Caller { owner: string; remote: boolean; sender?: unknown }

export interface SharingDeps {
  pages: { pageDir(id: string): Promise<string | null>; listIds(): Promise<string[]>; versions: PageVersions };
  userDataDir: () => string;
  personalPagesDir: () => string | null;
  projectPagesDir: (name: string) => Promise<string | null>;
  github: () => GithubClient | null;
  fetchFn: typeof fetch;
  appVersion: string;
  sharer: () => ScanContext;
  dialogs: { showOpen(sender: unknown, o: { multiple: boolean; types?: string[] }): Promise<string[] | null>; showSave(sender: unknown, o: { suggestedName: string; types?: string[] }): Promise<string | null> };
  saveAutomationDraft?: (draft: AutomationSummary) => Promise<void>;
  automationModel: () => ProposalContext['model'] | Promise<ProposalContext['model']>;
  /** The marketplace's pages catalog (task 22). Absent until it exists: listings are then "not in the marketplace". */
  lookupListing?: (id: string) => Promise<ListingRow | null>;
  /** How many people added a public listing (task 22's catalog). Absent until it exists: the answer then carries null, never a made-up number. */
  listingInstalls?: (id: string) => Promise<number | null>;
  catalogContentId?: (id: string) => Promise<string | null>;
  /** The marketplace's pages list (task 22). The two optional deps above are made from it; this one is what the listing page reads. */
  catalog?: Pick<PageCatalog, 'lookup' | 'installs' | 'read'>;
  pluginDirOf?: (pluginId: string) => Promise<string | null>;
  /** Tell every window and phone the list of pages with a newer version changed. */
  broadcastUpdates: (list: UpdateChangedEntry[]) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  registrySleep?: (ms: number) => Promise<void>;
  /** A fork of the publish pipeline, for tests. */
  fork?: RegistryDeps['fork'];
}

interface PrepSession { pageId: string; pageDir: string; result: PrepareResult | null }

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // above the 20 MB a package may hold, below the phone socket's 50 MB
const fail = (code: string, message: string, problems?: string[]): PageShareFailure => ({ ok: false, code, message, ...(problems ? { problems } : {}) });
const GENERIC = 'Something went wrong. Try again.';
const syncing = () => fail('SYNCING', 'Syncing... try again in a moment.'); // the same sentence the app already uses while files settle

export class PageSharingService {
  private preps = new CapabilityStore<PrepSession>(60 * 60_000);
  // WHY at most 4 (code review, finding 10): a paired phone could park 32 uploads of 25 MB (800 MB) for ten minutes. Four is
  // 100 MB at most, and the same on every door; the oldest is dropped when a fifth arrives. A phone may still do everything
  // except run programs (owner's decision); this only bounds what it can leave waiting.
  readonly fileTokens = new CapabilityStore<Buffer>(10 * 60_000, Date.now, 4);
  // WHY at most 4 (review 1, finding 19): each staged inspection holds the parsed package, its decoded files and the raw
  // bytes (about 3x the page, up to 60+ MB), so 32 of them could hold about 2 GB.
  private inspections = new CapabilityStore<StagedInspection>(30 * 60_000, Date.now, 4);
  private checker: UpdateChecker;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Pages with an update action running. WHY (code review, finding 15): Update on the phone and the computer at once could run two swaps. */
  private busy = new Set<string>();
  private async exclusive<T>(pageId: string, work: () => Promise<T>, busy: () => T): Promise<T> {
    if (this.busy.has(pageId)) return busy();
    this.busy.add(pageId);
    try { return await work(); } finally { this.busy.delete(pageId); }
  }

  constructor(private readonly deps: SharingDeps) {
    this.checker = new UpdateChecker({
      subjects: () => this.subjects(),
      // WHY built here from the catalog: the app passes only `catalog`, and without this a page added from the marketplace was
      // never offered an update. An unreadable list throws (that page is skipped), so it is never mistaken for "not listed".
      catalogContentId: deps.catalogContentId ?? (deps.catalog ? async (id) => {
        const r = await deps.catalog!.read();
        if (!r.ok) throw new Error('marketplace list unavailable');
        return r.pages.find((p) => p.id === id)?.contentId ?? null;
      } : undefined),
      lookupListing: deps.lookupListing ? async (id) => { const r = await deps.lookupListing!(id); return r ? { id: r.id, owner: r.owner, contentId: r.contentId } : null; } : undefined,
      checkGist: makeGistChecker({ fetchFn: deps.fetchFn, gist: this.gistDeps() }),
      pluginContentId: async (pluginId, part) => {
        const dir = await deps.pluginDirOf?.(pluginId);
        if (!dir) return null;
        const b = await buildPluginPage({ pluginId, pluginDir: dir, part, stagingRoot: this.stagingRoot() });
        return b.ok ? b.contentId : null;
      },
      changed: async (s) => isCopyChanged({ pageDir: s.pageDir, record: s.record, basePackage: await readBase({ userDataDir: deps.userDataDir }, s.pageId) }),
      now: deps.now ?? Date.now, sleep: deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))),
      appVersion: deps.appVersion, staggerMs: 4000, onChanged: deps.broadcastUpdates,
    });
  }

  private stagingRoot() { return path.join(this.deps.userDataDir(), 'page-staging'); }

  /** App start: staging folders from a closed popup or a crash are never wanted; then check for updates now and daily. */
  async start(): Promise<void> {
    await removeStaging(this.stagingRoot()).catch(() => {}); // benign: leftover staging is only disk space
    // Soon after start (not during it), then a gentle hourly look at whether a day has passed.
    setTimeout(() => { void this.checker.runIfDue(); }, 60_000).unref?.();
    this.timer = setInterval(() => { void this.checker.runIfDue(); }, 60 * 60_000);
    this.timer.unref?.();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  // ---- plumbing ------------------------------------------------------------------------------------

  private gistDeps(): GistDeps {
    const client = this.deps.github();
    const rawGist = makeRawFetcher(this.deps.fetchFn, ['gist.githubusercontent.com']);
    // client.api is the only way to talk to the GitHub API; without a client nothing here can be asked.
    const none = { api: async () => { throw Object.assign(new Error('no github'), { code: 'NO_CLIENT' }); } } as unknown as Pick<GithubClient, 'api'>;
    return { client: client ?? none, fetchRaw: async (url, o) => { const r = await rawGist(url, o); return { status: r.status, text: r.text }; }, readListing: makeListingReader(this.deps.fetchFn) };
  }

  private async subjects(): Promise<UpdateSubject[]> {
    const out: UpdateSubject[] = [];
    for (const id of await this.deps.pages.listIds()) {
      const dir = await this.deps.pages.pageDir(id);
      const record = dir ? await readRecord(dir) : null;
      if (dir && record?.source) out.push({ pageId: id, pageDir: dir, record });
    }
    return out;
  }

  private mapError(e: unknown): PageShareFailure {
    if (e instanceof GistError || e instanceof RegistryError || e instanceof InspectError || e instanceof AddError || e instanceof PrepareError) return fail(e.code, e.message);
    return fail('FAILED', GENERIC);
  }

  // ---- Share ---------------------------------------------------------------------------------------

  async prepare(c: Caller, pageId: string): Promise<PrepareAnswer> {
    const pageDir = await this.deps.pages.pageDir(pageId);
    if (!pageDir) return fail('NO_PAGE', 'This page is no longer in your library.');
    const session: PrepSession = { pageId, pageDir, result: null };
    const prepId = this.preps.issue(c.owner, session);
    try {
      const r = await prepareCopy({ pageDir, stagingRoot: this.stagingRoot(), prepId, sharer: this.deps.sharer() });
      session.result = r;
      return {
        ok: true, prepId, changes: r.changes, notIncluded: r.notIncluded, entries: r.entries, size: r.size, tooBig: r.tooBig, largeFiles: r.largeFiles,
        scan: { blocked: r.scan.blocked.length, asked: r.scan.asked.length },
        // WHY (review 3, finding 5): the screen can name what looks personal; bounded in number and length by askedItemViews.
        askedItems: askedItemViews(r.askedMatches),
      };
    } catch (e) {
      this.preps.drop(prepId);
      await removeStaging(this.stagingRoot(), prepId).catch(() => {}); // benign: nothing was promised about a failed prepare's folder
      if (e instanceof PrepareError) return fail(e.code, e.code === 'FILE_NOT_PLAIN' ? 'A file in this page is a link to somewhere else, so it cannot be shared.' : e.message);
      return fail('FAILED', GENERIC);
    }
  }

  async discard(c: Caller, prepId: string): Promise<{ ok: true }> {
    if (this.preps.take(prepId, c.owner)) await removeStaging(this.stagingRoot(), prepId).catch(() => {}); // benign: removed again at the next start
    return { ok: true };
  }

  /** The package for what was prepared, with the version number the sharer's counter gives it. No network. */
  private async buildFor(c: Caller, prepId: string, includeEntries: boolean) {
    const session = this.preps.get(prepId, c.owner);
    if (!session?.result) return { ok: false as const, error: fail('PREP_UNKNOWN', 'This share is no longer open. Start again.') };
    const prep = session.result;
    // A key or password is named as such first: there is no "share anyway" (design 2.2).
    if (prep.scan.blocked.some((f) => includeEntries || f.file !== 'your entries')) return { ok: false as const, error: fail('SECRET_FOUND', 'A key or password was found in this page, so it cannot be shared.') };
    // The assistant may have edited the staging copy: the same deterministic check as at prepare, again.
    const again = await revalidateStaging({ stagingDir: prep.stagingDir, before: prep, sharer: this.deps.sharer() });
    if (!again.ok) return { ok: false as const, error: fail('BLOCKED', 'Something in this page cannot be shared.', again.problems) };
    if (prep.tooBig) return { ok: false as const, error: fail('TOO_BIG', 'This page is larger than 20 MB.') };
    const record = await readRecord(session.pageDir);
    // WHY: a page added from someone else carries THEIR id; publishing it under that id would be impersonation.
    // WHY also an unreadable record (review 1, finding 13): a half-synced record must not turn a stranger's page into "mine".
    if (await notYours(session.pageDir, record)) return { ok: false as const, error: fail('NOT_YOURS', 'This page came from someone else. Make your own copy of it first.') };
    const read = (rel: string) => fs.readFile(path.join(prep.stagingDir, rel));
    const md = await read('page.md').catch(() => undefined); // benign: notes are optional
    const programs: Record<string, Buffer> = {};
    for (const p of prep.programFiles) programs[p] = await read(p);
    const name = typeof prep.pageJson.name === 'string' && prep.pageJson.name.trim() ? prep.pageJson.name : 'Page';
    // WHY the id is kept (two-install proof): a page has ONE hidden id for its life, whichever way it leaves. It is minted the
    // first time and remembered by `remember` once a package has actually left, so file, link and listing all agree.
    const packageId = record?.packageId ?? `${slugify(name)}-${crypto.randomBytes(3).toString('hex')}`;
    const starterData = includeEntries ? prep.entriesData : undefined;
    const input = {
      id: packageId, name, description: typeof prep.pageJson.description === 'string' ? prep.pageJson.description : '',
      pageHtml: await read('page.html'), pageJson: prep.pageJson, pageMd: md, programs, ...(starterData !== undefined ? { starterData } : {}),
      ...(record?.basedOn ? { basedOn: record.basedOn } : {}),
    };
    // Built once to learn the content id, then again with the number that content gets (the number is not in the id).
    const first = buildPackage({ ...input, version: 1 });
    const { version, history } = nextShareVersion(versionSeed(record), first.contentId);
    const built = version === 1 ? first : buildPackage({ ...input, version });
    return { ok: true as const, session, record, packageId, name, version, history, built };
  }

  /** Remember the page's hidden id and version numbers WITHOUT marking it shared (no `share` block: the Sharing row still
   *  reads "Not shared"). WHY: saving a file used to mint a new random id every time and never advance the version, so the
   *  receiver could never tell "another version of a page I have" from a stranger. */
  private async remember(b: { session: PrepSession; record: ShareRecord | null; packageId: string; version: number; history: Record<string, number>; built: { contentId: string } }): Promise<void> {
    const { session, record, packageId, version, history, built } = b;
    const packaged = { version: Math.max(version, ...Object.values(history)), lastContentId: built.contentId, history };
    const same = record?.packageId === packageId && record.packaged?.lastContentId === packaged.lastContentId && record.packaged.history[built.contentId] === version;
    if (same) return; // nothing new to remember: no write
    const base: ShareRecord = record ?? { v: 1, packageId, origin: 'local', source: null, contentId: await diskContentId(session.pageDir) };
    // Read again: the Save window can stay open while another device shares this page. Best effort: a record that
    // cannot be written must not stop the person from getting their file.
    await writeRecord(session.pageDir, { ...((await readRecord(session.pageDir)) ?? base), packaged }).catch(() => {}); // benign: the file is still produced; the next save tries again
  }

  private readonly publishing = new Map<string, Promise<unknown>>();

  /** WHY one at a time per page: two devices sharing it at once each saw "not shared yet" and made two links, one unknown to the app. */
  async publish(c: Caller, input: { prepId: string; who: PublishWho; includeEntries: boolean }): Promise<PublishAnswer> {
    const dir = this.preps.get(input.prepId, c.owner)?.pageDir;
    if (!dir) return this.publishNow(c, input);
    const run = (this.publishing.get(dir) ?? Promise.resolve()).then(() => this.publishNow(c, input));
    const settled = run.catch(() => {}); // benign: the caller gets the failure; this only lets the next one start
    this.publishing.set(dir, settled);
    try { return await run; }
    finally { if (this.publishing.get(dir) === settled) this.publishing.delete(dir); }
  }

  private async publishNow(c: Caller, input: { prepId: string; who: PublishWho; includeEntries: boolean }): Promise<PublishAnswer> {
    // WHY first: until the marketplace's server takes pages, "Everyone" would open a public pull request that nothing
    // checks or merges. A marketplace with no list of pages says so; the person still has the link and the file.
    if (input.who === 'everyone') {
      const list = await this.deps.catalog?.read();
      if (list && !list.ok && list.missing) return fail('NO_PAGES_MARKET', 'The marketplace is not taking pages yet. You can still share it with a link or save it as a file.');
    }
    const b = await this.buildFor(c, input.prepId, input.includeEntries === true);
    if (!b.ok) return b.error;
    const { session, record, packageId, name, version, history, built } = b;
    const client = this.deps.github();
    if (!client || !(await client.getToken().catch(() => null))) return fail('NO_GITHUB', 'GitHub is not connected, or its sign-in expired.'); // benign: no token is the same answer as no client
    const contentId = built.contentId;
    // The record to leave behind. WHY created when absent: a page that never had one gets its package id fixed now.
    const base: ShareRecord = record ?? { v: 1, packageId, origin: 'local', source: null, contentId: await diskContentId(session.pageDir) };
    try {
      if (input.who === 'private') {
        const link = record?.share?.link;
        const existing = link && record?.share
          ? { gistId: link.gistId, lastContentId: record.share.lastContentId, owner: new URL(link.url).pathname.split('/')[1] ?? '' }
          : undefined;
        const r = await publishGist(this.gistDeps(), { name, bytes: built.bytes, contentId, existing });
        const share: ShareState = { ...(record?.share ?? {}), version, lastContentId: contentId, history, mode: 'link', link: { gistId: r.gistId, url: r.url }, sharedDiskId: await diskContentId(session.pageDir).catch(() => undefined /* benign: without the reference the Sharing row simply never says "changed" */) };
        await this.saveShare(session.pageDir, base, share); // record last
        return { ok: true, mode: 'private', url: r.url, version, contentId, unchanged: !r.updated };
      }
      // Everyone: the same content already sent. A listing address means it is live: nothing new. A pull request address means it
      // was only submitted, so look at that request again; only a rejected one is sent anew.
      let reg: PublicPublishResult | null = null;
      if (record?.share?.mode === 'public' && record.share.lastContentId === contentId && record.share.listing) {
        const sent = record.share.listing.url;
        if (!extractPRNumber(sent)) return { ok: true, mode: 'public', status: 'live', prUrl: sent, listingUrl: sent, version, contentId, unchanged: true };
        reg = await lookAtSubmitted(this.registryDeps(client), { id: packageId, prUrl: sent, version, contentId });
        if (reg?.status === 'submitted') return { ok: true, mode: 'public', status: 'submitted', prUrl: sent, version, contentId, unchanged: true };
      }
      reg ??= await publishPublic(this.registryDeps(client), { id: packageId, name, bytes: built.bytes, contentId, version });
      if (reg.status === 'rejected') return fail('REJECTED', reg.reason);
      const listing = { id: packageId, url: reg.status === 'live' ? reg.listingUrl : reg.prUrl };
      // The private link ends only once the listing is confirmed live; until then people holding it are not stranded.
      // One that GitHub would not remove is still live, so the record keeps knowing it.
      const oldLink = record?.share?.link;
      const removed = !!oldLink && mayRemovePrivateLink(reg) && await deleteGist(this.gistDeps(), oldLink.gistId).catch(() => false); // benign: false keeps the link in the record
      const keepLink = removed ? undefined : oldLink;
      const share: ShareState = { version, lastContentId: contentId, history, mode: 'public', ...(keepLink ? { link: keepLink } : {}), listing, sharedDiskId: await diskContentId(session.pageDir).catch(() => undefined /* benign: without the reference the Sharing row simply never says "changed" */) };
      await this.saveShare(session.pageDir, base, share);
      return { ok: true, mode: 'public', status: reg.status, prUrl: reg.prUrl, ...(reg.status === 'live' ? { listingUrl: reg.listingUrl } : {}), version, contentId, unchanged: false };
    } catch (e) { return this.mapError(e); }
  }

  /** WHY read again: GitHub can take minutes, and an answer about notes or programs written meanwhile must survive. */
  private async saveShare(pageDir: string, base: ShareRecord, share: ShareState): Promise<void> {
    // `packageId` stays the one just published, even if a Save made a record with another meanwhile.
    await writeRecord(pageDir, { ...((await readRecord(pageDir)) ?? base), packageId: base.packageId, share });
  }

  private registryDeps(client: GithubClient): RegistryDeps {
    const raw = makeRawFetcher(this.deps.fetchFn, ['raw.githubusercontent.com']);
    return { client, fetchRaw: async (url) => { const r = await raw(url); return { status: r.status, text: r.text }; }, fork: this.deps.fork, sleep: this.deps.registrySleep, now: this.deps.now };
  }

  async packageBytes(c: Caller, prepId: string): Promise<PackageBytesAnswer> {
    // WHY includeEntries false: saving a file for a phone never carries the person's entries (the switch is the popup's).
    const b = await this.buildFor(c, prepId, false);
    if (!b.ok) return b.error;
    await this.remember(b);
    return { ok: true, base64: b.built.bytes.toString('base64'), fileName: `${b.packageId.replace(/-[a-z0-9]{6}$/, '')}-v${b.version}.page`, version: b.version };
  }

  async saveFile(c: Caller, prepId: string, includeEntries = false): Promise<SaveFileAnswer> {
    // WHY refused for a phone here, not in the table: the Save window would open on the COMPUTER's screen. A phone
    // gets the bytes (packageBytes) and saves them itself.
    if (c.remote) return { ok: false, code: 'USE_PACKAGE_BYTES', message: 'Use the download on this device.' };
    const b = await this.buildFor(c, prepId, includeEntries);
    if (!b.ok) return b.error;
    const fileName = `${b.packageId.replace(/-[a-z0-9]{6}$/, '')}-v${b.version}.page`;
    const target = await this.deps.dialogs.showSave(c.sender, { suggestedName: fileName, types: ['.page'] });
    if (!target) return { ok: false, code: 'CANCELLED', message: 'Nothing was saved.' };
    const tmp = `${target}.tmp.${process.pid}`;
    try { await fs.writeFile(tmp, b.built.bytes); await fs.rename(tmp, target); }
    catch { await fs.rm(tmp, { force: true }).catch(() => {}); return fail('WRITE_FAILED', 'The file could not be saved there.'); } // benign: the failure is the answer; cleanup of our own temp file
    await this.remember(b); // only once a file really left: a cancelled Save window burns no number
    return { ok: true, fileName: path.basename(target), version: b.version };
  }

  // ---- Add -----------------------------------------------------------------------------------------

  async chooseFile(c: Caller): Promise<ChooseFileAnswer> {
    // WHY the same refusal: an Open window must never appear on the computer because a phone asked.
    if (c.remote) return { ok: false, code: 'USE_UPLOAD', message: 'Choose the file on this device.' };
    const picked = await this.deps.dialogs.showOpen(c.sender, { multiple: false, types: ['.page'] });
    if (!picked?.length) return { ok: false, code: 'CANCELLED', message: 'No file was chosen.' };
    try {
      const st = await fs.stat(picked[0]);
      if (!st.isFile() || st.size > MAX_UPLOAD_BYTES) return { ok: false, code: 'TOO_BIG', message: 'This is larger than a page can be.' };
      return { ok: true, fileToken: this.fileTokens.issue(c.owner, await fs.readFile(picked[0])), fileName: path.basename(picked[0]) };
    } catch { return { ok: false, code: 'READ_FAILED', message: 'That file could not be read.' }; }
  }

  async upload(c: Caller, base64: string): Promise<UploadAnswer> {
    if (typeof base64 !== 'string' || base64.length > Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 8) return fail('TOO_BIG', 'This is larger than a page can be.');
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_UPLOAD_BYTES) return fail('NOT_A_PAGE', 'This is not a page YouCoded can open.');
    return { ok: true, fileToken: this.fileTokens.issue(c.owner, bytes) };
  }

  async inspect(c: Caller, source: InspectRequestSource): Promise<InspectAnswer> {
    const raw = makeRawFetcher(this.deps.fetchFn, ['raw.githubusercontent.com']);
    // WHY first: a list that cannot be read is not the same as a page that is not in it (that was the message before).
    if ((source as { listingId?: unknown } | null)?.listingId) {
      const list = await this.deps.catalog?.read();
      if (list && !list.ok && !list.missing) return fail('LINK_OFFLINE', 'The marketplace could not be reached.');
    }
    try {
      const r = await inspectPackage({
        gist: this.gistDeps(),
        fetchRaw: async (url, o) => { const x = await raw(url, o); return { status: x.status, bytes: x.bytes }; },
        fileTokens: this.fileTokens, inspections: this.inspections,
        lookupListing: async (id) => (await this.deps.lookupListing?.(id)) ?? null,
        findByPackageId: (id) => this.findByPackageId(id),
        appVersion: this.deps.appVersion,
      }, source, c.owner);
      return { ok: true, ...r };
    } catch (e) { return this.mapError(e); }
  }

  private async findByPackageId(packageId: string) {
    for (const s of await this.subjects()) {
      if (s.record.packageId === packageId) return { pageId: s.pageId, contentId: s.record.contentId, displayVersion: s.record.displayVersion };
    }
    // A page with a record but no source (added from a file, or the person's own) is also "the one you have".
    for (const id of await this.deps.pages.listIds()) {
      const dir = await this.deps.pages.pageDir(id); const rec = dir ? await readRecord(dir) : null;
      if (rec?.packageId === packageId) return { pageId: id, contentId: rec.contentId, displayVersion: rec.displayVersion };
    }
    return null;
  }

  async add(c: Caller, input: { inspectId: string; mode: AddMode; projectName?: string; tickedAutomations?: number[] }): Promise<AddAnswer> {
    if (!['add', 'second-copy', 'own'].includes(input.mode)) return fail('BAD_REQUEST', 'That is not a choice.');
    // WHY a project NAME and never a path: main looks the folder up itself, so a request cannot aim a write anywhere.
    let target: AddTarget = { home: 'personal' };
    let projectDir: string | null = null;
    if (input.projectName) {
      projectDir = await this.deps.projectPagesDir(String(input.projectName));
      if (!projectDir) return fail('NO_LIBRARY', 'That project is not available.');
      target = { home: 'project', name: String(input.projectName), path: projectDir };
    }
    try {
      const r = await addPage({
        inspections: this.inspections,
        pagesDir: (t) => (t.home === 'personal' ? this.deps.personalPagesDir() : projectDir),
        userDataDir: this.deps.userDataDir, saveAutomationDraft: this.deps.saveAutomationDraft, automationModel: this.deps.automationModel,
      }, { inspectId: input.inspectId, owner: c.owner, mode: input.mode, target, tickedAutomations: Array.isArray(input.tickedAutomations) ? input.tickedAutomations.filter(Number.isInteger) : [] });
      return { ok: true, pageId: r.pageId, slug: r.slug, packageId: r.packageId, notesWithheld: r.notesWithheld, automations: r.automations };
    } catch (e) { return this.mapError(e); }
  }

  // ---- Updates -------------------------------------------------------------------------------------

  updates(): UpdateChangedEntry[] {
    return this.checker.results().filter((e) => e.state === 'available').map((e) => ({ pageId: e.pageId, contentId: e.contentId as string, changed: e.changed }));
  }

  /** A plugin was installed, updated or removed: look again at every page that came with a plugin (they are never polled; design 3.8).
   *  WHY no plugin id: the skill provider's change signal does not say which plugin changed, and the look is cheap (only pages whose record
   *  says "from a plugin" are read, and today none can exist until a plugin's page can be added). It only refreshes update flags: it adds
   *  nothing to the library, and a plugin that is gone marks its pages "gone" (no banner), never deleting a person's page. */
  async pluginsChanged(): Promise<void> {
    if (this.pluginScan) return this.pluginScan; // one look at a time; a change arriving mid-look is covered by the next signal
    this.pluginScan = (async () => {
      try {
        const ids = new Set<string>();
        for (const s of await this.subjects()) if (s.record.source?.kind === 'plugin') ids.add(s.record.source.pluginId);
        for (const id of ids) await this.checker.rescanPlugin(id);
      } catch { /* benign: the daily check and the next plugin change look again */ } finally { this.pluginScan = null; }
    })();
    return this.pluginScan;
  }
  private pluginScan: Promise<void> | null = null;

  /** The notes that came with someone else's page, and Allow / Don't use for them (page-notes.ts). */
  async notes(pageId: string): Promise<PageNotesAnswer> {
    const pageDir = await this.deps.pages.pageDir(pageId);
    if (!pageDir) return fail('NO_PAGE', 'This page is no longer in your library.');
    return { ok: true, ...(await readPageNotes(pageDir)) };
  }
  async answerNotes(pageId: string, allow: boolean, hash: string): Promise<{ ok: true } | PageShareFailure> {
    const pageDir = await this.deps.pages.pageDir(pageId);
    if (!pageDir) return fail('NO_PAGE', 'This page is no longer in your library.');
    return (await answerPageNotes(pageDir, allow, hash)) ? { ok: true } : fail('NOTES_CHANGED', 'The notes changed. Read them again, then choose.');
  }

  /** What the page's Sharing row says, read from the page's own record (design "Changed while building" 42). */
  async state(pageId: string): Promise<ShareStateAnswer> {
    const pageDir = await this.deps.pages.pageDir(pageId);
    if (!pageDir) return fail('NO_PAGE', 'This page is no longer in your library.');
    const record = await readRecord(pageDir).catch(() => null); // benign: an unreadable record reads as "not shared"; the share flow rewrites it
    const share = record?.share;
    // WHY `notYours` here: the Share button is hidden for a page that publish would refuse, instead of offering a button that always fails.
    if (!share || (share.mode === 'link' && !share.link) || (share.mode === 'public' && !share.listing)) return { ok: true, mode: 'none', unpublished: false, installs: null, ...(await notYours(pageDir, record) ? { notYours: true as const } : {}) };
    // WHY compared with the page's files as they were when last shared (`sharedDiskId`), not with the package's content id: the package
    // leaves things out (entries, device address), so the two never match and every page would read as changed. A record from before this
    // field existed has no reference, so it reads as unchanged rather than guessing.
    const unpublished = share.sharedDiskId ? (await diskContentId(pageDir).catch(() => share.sharedDiskId)) !== share.sharedDiskId : false;
    if (share.mode === 'link') return { ok: true, mode: 'link', url: share.link!.url, version: share.version, installs: null, unpublished };
    let installs: number | null = null;
    try { installs = (await this.deps.listingInstalls?.(share.listing!.id)) ?? null; } catch { installs = null; } // benign: the count is only a nicety
    return { ok: true, mode: 'public', url: share.listing!.url, version: share.version, installs, unpublished };
  }

  /** What the listing page draws for the page this person published, from the marketplace's own list. `listing: null` when the
   *  marketplace does not know it (not accepted yet, or nothing reachable and nothing saved): the screen then opens the web address. */
  async listing(pageId: string): Promise<ListingAnswer> {
    const pageDir = await this.deps.pages.pageDir(pageId);
    if (!pageDir) return fail('NO_PAGE', 'This page is no longer in your library.');
    const record = await readRecord(pageDir).catch(() => null); // benign: an unreadable record reads as "no listing"
    const id = record?.share?.mode === 'public' ? record.share.listing?.id : undefined;
    const catalog = this.deps.catalog;
    if (!id || !catalog) return { ok: true, listing: null };
    const row = await catalog.lookup(id).catch(() => null); // benign: any failure reads as "the marketplace does not know it right now"
    if (!row) return { ok: true, listing: null };
    const installs = await catalog.installs(id).catch(() => null); // benign: the count is only a nicety
    // WHY the original's name only when it is itself listed: the package carries just its id, and a name read from anywhere else
    // would be a guess. No name known means the "Originally forked from" line is simply not drawn.
    let forkedFrom: string | undefined;
    if (row.basedOnId) { const base = await catalog.lookup(row.basedOnId).catch(() => null); forkedFrom = base?.name; } // benign: no name, no line
    return { ok: true, listing: { id: row.id, name: row.name, description: row.description, owner: row.owner, version: row.version, icon: row.icon, installs, connections: row.connections, programs: row.programs, ...(forkedFrom ? { forkedFrom } : {}) } };
  }

  /** Every published page, for the marketplace's Pages tab. No list on the server is said as such, never as "no pages". */
  async browse(): Promise<BrowseAnswer> {
    const catalog = this.deps.catalog;
    const r = await catalog?.read();
    if (!catalog || !r || (!r.ok && r.missing)) return { ok: true, pages: null, offline: false };
    if (!r.ok) return fail('OFFLINE', 'The marketplace could not be reached.');
    // The first count fetches the public numbers once; the rest read that copy.
    if (r.pages[0]) await catalog.installs(r.pages[0].id).catch(() => null); // benign: the count is only a nicety
    const pages = await Promise.all(r.pages.map(async (row) => {
      const installs = await catalog.installs(row.id).catch(() => null); // benign: the count is only a nicety
      const forkedFrom = row.basedOnId ? r.pages.find((p) => p.id === row.basedOnId)?.name : undefined;
      return { id: row.id, name: row.name, description: row.description, owner: row.owner, version: row.version, icon: row.icon, installs, connections: row.connections, programs: row.programs, ...(forkedFrom ? { forkedFrom } : {}) };
    }));
    return { ok: true, pages, offline: r.offline };
  }

  private async settle(pageId: string, applied: boolean): Promise<void> {
    await this.checker.settle(pageId, applied).catch(() => {}); // benign: the person's choice already took effect; the daily check corrects the banner
  }

  private applyDeps(): ApplyDeps & ChatDeps {
    return {
      fetchPackage: async (source) => {
        if (source.kind === 'gist') {
          try { return { bytes: (await readGistPackage(this.gistDeps(), source.id)).bytes }; }
          catch (e) { throw e instanceof GistError ? Object.assign(new Error(e.message), { code: e.code }) : e; }
        }
        if (source.kind === 'plugin') {
          const dir = await this.deps.pluginDirOf?.(source.pluginId);
          const b = dir ? await buildPluginPage({ pluginId: source.pluginId, pluginDir: dir, part: source.part, stagingRoot: this.stagingRoot() }) : null;
          if (!b?.ok) throw Object.assign(new Error('plugin page unavailable'), { code: 'LINK_GONE' });
          return { bytes: b.bytes };
        }
        // Marketplace listing: the catalog's pinned file, checked against its hash, exactly as inspect does.
        const row = await this.deps.lookupListing?.(source.kind === 'catalog' ? source.id : '');
        if (!row) throw new Error('listing unavailable');
        const raw = makeRawFetcher(this.deps.fetchFn, ['raw.githubusercontent.com']);
        // Same checked URL and the larger cap inspect uses (review 1, finding 10): an update must not read what Add refuses.
        const r = await raw(listingPackageUrl(row), { maxBytes: LISTING_MAX_BYTES });
        if (r.status === 404) throw Object.assign(new Error('gone'), { code: 'LINK_GONE' });
        if (r.status !== 200 || crypto.createHash('sha256').update(r.bytes).digest('hex') !== row.fileHashes['package.page']) throw new Error('listing did not verify');
        return { bytes: r.bytes };
      },
      versions: this.deps.pages.versions, userDataDir: this.deps.userDataDir, appVersion: this.deps.appVersion,
    };
  }

  async updateApply(_c: Caller, input: { pageId: string; choice: UpdateChoiceRequest; contentId?: string }): Promise<UpdateApplyAnswer> {
    const pageDir = await this.deps.pages.pageDir(input.pageId);
    if (!pageDir) return fail('NO_PAGE', 'This page is no longer in your library.');
    if (input.choice === 'later') { this.checker.later(input.pageId); return { ok: true }; }
    if (input.choice === 'keep-changes') {
      return this.exclusive(input.pageId, async () => {
        const r = await startKeepChanges(this.applyDeps(), { pageId: input.pageId, pageDir });
        if (!r.ok) return fail(r.code, r.message);
        await this.settle(input.pageId, true);
        return { ok: true as const, chatMessage: r.message };
      }, syncing);
    }
    if (!['update', 'replace', 'keep-mine'].includes(input.choice)) return fail('BAD_CHOICE', 'That is not a choice.');
    return this.exclusive(input.pageId, async () => {
      const r = await applyUpdate(this.applyDeps(), { pageId: input.pageId, pageDir, choice: input.choice as 'update' | 'replace' | 'keep-mine', contentId: typeof input.contentId === 'string' ? input.contentId : undefined });
      if (r.ok) await this.settle(input.pageId, input.choice !== 'keep-mine');
      return r.ok ? { ok: true as const, contentId: r.contentId, displayVersion: r.displayVersion } : fail(r.code, r.message);
    }, syncing);
  }

  async keepChanges(_c: Caller, input: { pageId: string; action: KeepChangesAction }): Promise<KeepChangesAnswer> {
    const pageDir = await this.deps.pages.pageDir(input.pageId);
    if (!pageDir) return fail('NO_PAGE', 'This page is no longer in your library.');
    const deps = this.applyDeps();
    const args = { pageId: input.pageId, pageDir };
    // 'keep' and 'put-back' change files, so they take the same turn as an update; the two read-only actions never wait.
    if (input.action === 'keep' || input.action === 'put-back') return this.exclusive(input.pageId, () => this.keepChangesNow(deps, args, input.action), syncing);
    return this.keepChangesNow(deps, args, input.action);
  }

  private async keepChangesNow(deps: ReturnType<PageSharingService['applyDeps']>, args: { pageId: string; pageDir: string }, action: KeepChangesAction): Promise<KeepChangesAnswer> {
    const input = { pageId: args.pageId, action };
    switch (input.action) {
      case 'pending': { const p = await pendingKeepChanges(deps, input.pageId); return { ok: true, pending: !!p, ...(p ? { restoreAt: p.restoreAt } : {}) }; }
      case 'check': return { ok: true, checks: await checkAfterTurn(deps, args) };
      case 'keep': { const r = await acceptKeepChanges(deps, args); return r.ok ? { ok: true } : fail('CHECKS_FAILED', 'This version cannot be kept yet.', r.problems); }
      case 'put-back': {
        const r = await putBackKeepChanges(deps, args);
        if (!r.ok) return fail('PUT_BACK_FAILED', r.message);
        await this.settle(args.pageId, false); // the newer version is on offer again
        return { ok: true };
      }
      default: return fail('BAD_REQUEST', 'That is not a choice.');
    }
  }
}

let service: PageSharingService | null = null;
export const getPageSharingService = (): PageSharingService | null => service;
export function initPageSharingService(deps: SharingDeps): PageSharingService {
  service?.stop();
  service = new PageSharingService(deps);
  return service;
}
