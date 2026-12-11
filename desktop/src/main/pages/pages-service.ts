// YouCoded Pages — the main-process service: one PagesStore, one watcher on
// the Personal space's Pages/, a subscription to the project watcher for
// Pages/ under any known project, and one debounced `pages:changed` broadcast
// with the fresh list. ipc-handlers.ts and remote-server.ts both reach it
// through getPagesService(), so a phone over remote access sees the same
// changes a desktop window does.
//
// Design: youcoded-dev/docs/archive/specs/2026-09-17-youcoded-pages-phase1-technical-design.md §3.
import { PageChatsStore } from './page-chats-store';
import { PageVersions } from './page-versions';
import { recoverSwap } from './sharing/page-swap';
import { baseDirFor } from './sharing/page-install';
import { keepChangesDirFor } from './sharing/page-update-chat';
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import chokidar, { type FSWatcher } from 'chokidar';
import { PagesStore, PAGES_DIR, isUnderPagesDir, type PagesStoreDeps } from './pages-store';
import { fingerprint, keyPlacement, savedKeyTarget, withApprovedAddress } from './page-connections';
import { kindOf } from './page-kinds';
import { decidePageOpen } from '../../shared/page-open-rule';
import { partsLayout } from './page-connection-fields';
import { log } from '../logger';
import { PlaidItemsStore, cleanPlaidRequest, openPlaidLink, parseCredentials, runPlaid } from './plaid';
import { cleanDeviceAddress } from '../../shared/page-device-address';
import { setPersonalPagesRoot } from '../claude-code-pages-mcp';
import { hashHtml, savedKeyId, splitSavedKeyId, type PageApproval } from './connections-store';
import { PageRateGate, performPageFetch, type PageCredential } from './page-fetch';
import { PageProgramRunner } from './page-program';
import { checkDeviceSocketAccess, performPageSocket, type DeviceSocketAccess, type PageSocketContext } from './page-socket';
import { PageLiveSockets, type LiveWsLike } from './page-live-socket';
import { PageLiveVideos } from './page-live-video';
import { PageFiles, type FileLine, type FilesAccess, type PageFilesDeps } from './page-files';
import type { ExternalChangeEvent } from '../artifacts/project-watcher';
import type {
  PageApproveResult, PageConnection, PageOpenResult, PageFetchRequest, PageFetchResult,
  PageProgramResult, PageRefreshState, PageSummary, PlaidResult, SavedPageKey,
  PageAssistantChat, PageVersionsAnswer,
} from '../../shared/pages-types';
import { MAX_PAGE_PROGRAM_INPUT, PLAID_SERVICE, plaidAddress } from '../../shared/pages-types';
import { reportFailure } from '../report-failure';

const DEBOUNCE_MS = 300;

/** A key must be typed on the computer that will hold it. "No keys on the
 *  phone" was a renderer rule until design review 1 finding 13; it is enforced
 *  here, where a crafted message cannot get past it. */
const NO_KEYS_FROM_REMOTE =
  'A key can only be added on the computer running YouCoded. Open this page there to add it.';

export interface PagesServiceDeps extends PagesStoreDeps {
  /** Fan a fresh list out to every window and to remote clients. */
  broadcast: (pages: PageSummary[]) => void;
  /** The signed-in YouCoded account's bearer token, for a `youcoded` connection. */
  youcodedToken?: () => Promise<string | null> | string | null;
  /** The app's stored GitHub token, for a `github` connection. */
  githubToken?: () => Promise<string | null>;
  /** Test injection, handed straight to guardedFetch. Production leaves both
   *  unset and gets the real network. */
  fetchImpl?: typeof fetch;
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  /** Test injection for a page's socket exchange (page-socket.ts). */
  socketConnect?: PageSocketContext['connect'];
  /** Test injection for a page's LIVE socket (page-live-socket.ts). */
  liveSocketConnect?: (url: string, headers: Record<string, string>) => LiveWsLike;
  /** Test injection: the connected-banks store. Production builds it from `connections`. */
  plaidItems?: PlaidItemsStore;
  /** Test injection: opening Plaid's sign-in page (production: openPlaidLink). */
  openExternal?: (url: string) => Promise<void> | void;
  /** Test injection: the time limit on a page's program (production: 120 s, page-program.ts). */
  programTimeoutMs?: number;
  /** The computer's Open / Save / Choose folder windows and its bin, for a page's files
   *  (pages-finish step 2). Absent on the headless backend and in tests: a pick then goes
   *  through YouCoded's own chooser, and remove is refused. */
  fileDialogs?: Pick<PageFilesDeps, 'showOpen' | 'showSave' | 'showFolder' | 'trash'>;
  /** Test injection: the home a page's `all` files line is confined to. */
  filesHome?: string;
  /** A page is being deleted: delete the automations chosen and unlink the rest (automations-service.ts).
   *  Absent in tests and until automations start: only the page itself is removed. */
  automationsForDeletedPage?: (pageId: string, deleteAutomations: string[]) => Promise<void>;
}

class PagesService {
  readonly store: PagesStore;
  private watcher: FSWatcher | null = null;
  private watchedRoot: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Freshness, per page. In memory and never on disk (design §3, finding 10):
   *  a fetch can happen 60x a minute, and approvals must not share that write
   *  path. It rides the `pages:changed` broadcast instead. */
  private readonly freshness = new Map<string, PageRefreshState>();
  private readonly gate = new PageRateGate();
  /** Live connections to home devices (page-live-socket.ts). Every connect and
   *  reconnect asks `socketAccess`, so the approval chain is the same one the
   *  one-shot exchange uses and is re-run each time. */
  readonly sockets: PageLiveSockets;
  /** Camera video played by the app (page-live-video.ts): main's own socket per
   *  video, same owners, same access chain, counted apart from `sockets`. */
  readonly videos: PageLiveVideos;
  /** Programs a page is running (page-program.ts): tracked per page and per window so closing either stops them. */
  readonly programs: PageProgramRunner;
  /** A page's file door (page-files.ts): handles per page and window, dropped with either. */
  readonly files: PageFiles;
  /** The page's assistant (pages-finish step 3): which chats belong to which page, and the page's versions. */
  readonly assistantChats: PageChatsStore;
  readonly versions: PageVersions;
  /** What each page looked like last listing (code stamp + connections), so a
   *  change to either closes that page's live sockets. */
  private readonly seenSignature = new Map<string, string>();

  /** Connected banks (plaid.ts), kept beside the page connections under the same keychain. */
  private readonly plaidItems: PlaidItemsStore | undefined;

  constructor(private readonly deps: PagesServiceDeps) {
    this.programs = new PageProgramRunner(deps.programTimeoutMs);
    this.store = new PagesStore({
      ...deps, refreshState: (id) => this.freshness.get(id),
      // WHY the pinned restore point: it is what a cut-short update rolls back to (page-swap.ts).
      recoverSwap: deps.recoverSwap ?? ((id, dir) => recoverSwap(dir, (at) => this.versions.restorePinned(id, at))),
    });
    // WHY the app's own folder (userData), like the per-device pins fallback: both are about this computer.
    this.assistantChats = new PageChatsStore(() => path.join(deps.localFallbackDir(), 'page-assistant-chats.json'));
    this.versions = new PageVersions({ root: () => deps.localFallbackDir(), pageDir: (id) => this.store.pageDir(id) });
    this.plaidItems = deps.plaidItems ?? (deps.connections ? new PlaidItemsStore(deps.connections.userDataDir, deps.connections.secrets) : undefined);
    this.sockets = new PageLiveSockets({
      access: (pageId, url, signal) => this.socketAccess(pageId, url, signal),
      gate: this.gate,
      connect: deps.liveSocketConnect,
    });
    this.videos = new PageLiveVideos({
      access: (pageId, connectionId, signal) => this.videoAccess(pageId, connectionId, signal),
      gate: this.gate,
      connect: deps.liveSocketConnect,
    });
    this.files = new PageFiles({
      ...deps.fileDialogs,
      access: (pageId) => this.filesAccess(pageId),
      // A newly remembered file shows in Page settings → Files, so the list goes out again.
      rememberFile: async (pageKey, lineId, name, filePath) => {
        const id = (await deps.connections?.rememberFile(pageKey, lineId, name, filePath).catch(() => null)) ?? null; // benign: a file that cannot be remembered is still handed to the page, just not kept for next time
        if (id) this.schedule();
        return id;
      },
      // YouCoded's own folders: its settings and keys, and every Pages folder it knows.
      protectedRoots: () => {
        const personal = deps.personalRoot();
        return [deps.localFallbackDir(), ...(personal ? [path.join(personal, PAGES_DIR)] : []), ...this.projectWatchers.keys()];
      },
      gate: this.gate,
      home: deps.filesHome,
    });
  }

  // ── The page's assistant (pages-finish step 3) ──
  async assistantChatsOf(id: string): Promise<PageAssistantChat[]> { return this.assistantChats.list(id); }
  async listVersions(id: string): Promise<PageVersionsAnswer> {
    if (!(await this.store.pageDir(id))) return { ok: false, message: 'This page is no longer in your library.' };
    return { ok: true, versions: await this.versions.list(id) };
  }
  /** Put a version back; what was there is saved first, labelled with the time it was replaced. */
  async restoreVersion(id: string, at: number): Promise<PageVersionsAnswer> {
    const when = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    const r = await this.versions.restore(id, at, `Before putting back a version at ${when}`);
    if (!r.ok) return r;
    this.schedule();
    return { ok: true, versions: await this.versions.list(id) };
  }

  /** Delete a page for good (Page settings → Delete page; decks step4d Q-deletepage, step4f F-warning).
   *  Goes: the page's folder, its saved versions, its list of chats, and its approvals, folders and open
   *  sites (pruned with the list, as for any page that disappears). Each linked automation is deleted when
   *  it is named in `deleteAutomations`, otherwise only unlinked and it carries on.
   *  WHY the folder first: if that fails nothing else has been touched and the page is still whole. */
  async deletePage(id: string, deleteAutomations: string[]): Promise<PageSummary[]> {
    const dir = await this.store.pageDir(id);
    // Already gone (its folder removed by hand, or deleted in another window), or a built-in page with no
    // folder of its own: there is nothing to remove, but automations still linked to it are dealt with.
    if (!dir) {
      await this.deps.automationsForDeletedPage?.(id, deleteAutomations).catch((err) => reportFailure({ what: "update a deleted page's automations", cause: err, where: 'Pages' })); // WHY reported: otherwise automations stay linked to a page that is gone, with no trace of why
      return this.listAndWatch();
    }
    // WHY re-checked here: this removes a whole folder, so it must be one directly inside a Pages folder
    // and nothing else, whatever the id resolved to.
    if (path.basename(path.dirname(dir)) !== PAGES_DIR) throw new Error('This page’s folder is not where pages are kept, so nothing was deleted.');
    this.closeLiveFor(id, undefined, 'This page was deleted.');
    // The bin when this computer has one (a last chance to get it back); otherwise removed outright.
    const trash = this.deps.fileDialogs?.trash;
    if (trash) await trash(dir).catch(() => fsp.rm(dir, { recursive: true, force: true }));
    else await fsp.rm(dir, { recursive: true, force: true });
    await this.versions.forget(id).catch(() => { /* benign: leftovers are harmless and unreachable */ });
    await this.assistantChats.forgetPage(id).catch(() => {}); // benign: leftover chat-list rows for a deleted page are unreachable
    // WHY (code review, finding 9c): a page added again under the same id would inherit the old received copy and a stale
    // Keep / Put back note. Best effort: leftovers are only disk space.
    const ud = this.deps.connections?.userDataDir;
    if (ud) for (const d of [baseDirFor(ud, id), keepChangesDirFor({ userDataDir: () => ud }, id)]) await fsp.rm(d, { recursive: true, force: true }).catch(() => {}); // benign: a leftover folder is only disk space
    await this.deps.automationsForDeletedPage?.(id, deleteAutomations).catch((err) => log('WARN', 'Pages', 'automations of a deleted page were not updated', { error: String(err) }));
    const pages = await this.listAndWatch();
    this.deps.broadcast(pages);
    return pages;
  }

  /** The approved files lines of a page, with their folders and remembered files; read
   *  fresh on every file call, so a removed line or a changed page stops at once. */
  private async filesAccess(pageId: string): Promise<FilesAccess | null> {
    const store = this.deps.connections;
    const info = await this.store.connectionsOf(pageId);
    const pageKey = await this.store.approvalKeyFor(pageId);
    if (!store || !info || !pageKey) return null;
    const records = await store.approvalsFor(pageKey).catch(() => ({} as Record<string, PageApproval>));
    const lines: FileLine[] = info.connections.flatMap((c) => (c.kind === 'files' && records[c.id]?.fingerprint === fingerprint(c)
      ? [{ id: c.id, level: c.level, access: c.access, ...(c.types ? { types: c.types } : {}) }] : []));
    const { folders, remembered } = await store.filesFor(pageKey);
    return { pageKey, lines, folders, remembered, pageDir: await this.store.pageDir(pageId) };
  }

  /** WHY one place: every site that must stop a page's live connections (an
   *  approval change, a removed connection, a deleted key, a changed page)
   *  stops its videos too, so the two cannot drift. */
  private closeLiveFor(pageId: string, connectionId?: string, why?: string): void {
    this.sockets.closeFor(pageId, connectionId, why);
    this.videos.closeFor(pageId, connectionId, why);
    // WHY programs too: a program was allowed for one version of the page. A changed page, a withdrawn line
    // or a fresh approval stops what is running; the page's frame reloads or asks again anyway. A removed
    // connection that was not the program's own does not need this, but it is the rarer, cheaper mistake.
    this.programs.stopPage(pageId, 'The page changed or an approval changed, so the program was stopped.');
    // Files picked under the old yes are let go: the page asks for them again.
    this.files.closePage(pageId);
  }

  /** A window or remote client went away: its sockets and videos go with it. */
  closeOwner(ownerKey: string): void {
    this.sockets.closeOwner(ownerKey);
    this.videos.closeOwner(ownerKey);
    this.programs.stopOwner(ownerKey);
    this.files.closeOwner(ownerKey);
  }

  /** Start (or re-point) the Personal watcher. Safe to call again: the
   *  Personal root can appear after sync spaces turn on. The watch is on the
   *  Personal ROOT with everything but Pages/ ignored, because Pages/ itself
   *  usually does not exist until the first page is made and a watch on a
   *  missing folder never fires (found 2026-09-17). */
  ensureWatching(): void {
    const personal = this.deps.personalRoot();
    if (personal === this.watchedRoot) return;
    void this.watcher?.close().catch(() => {});
    this.watcher = null;
    this.watchedRoot = personal;
    if (!personal) return;
    const pagesRoot = path.join(personal, PAGES_DIR);
    try {
      // Same shape as project-watcher.ts: wait for writes to settle so a page
      // the skill is still writing is not listed half-done. depth 4 covers
      // Personal/Pages/<slug>/<file> and the .pins folder.
      this.watcher = chokidar.watch(personal, {
        ignoreInitial: true, followSymlinks: false, depth: 4,
        ignored: (p: string) => p !== personal && p !== pagesRoot && !p.startsWith(pagesRoot + path.sep),
        awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
      });
      this.watcher.on('all', () => this.schedule());
      this.watcher.on('error', () => { /* degrade to list()-on-demand, never throw */ });
    } catch { this.watcher = null; }
  }

  /** Watch a project's Pages/ directly once it exists. The project watcher
   *  (review F8) only runs while a window has that project's files open, so a
   *  page made in a folder nobody is browsing would never announce itself. One
   *  small watcher per project that actually has pages (found 2026-09-17). */
  private projectWatchers = new Map<string, FSWatcher>();
  ensureProjectPagesWatched(projectPaths: string[]): void {
    const wanted = new Set(projectPaths.map((p) => path.join(p, PAGES_DIR)));
    for (const [root, w] of this.projectWatchers) {
      if (!wanted.has(root)) { void w.close().catch(() => {}); this.projectWatchers.delete(root); }
    }
    for (const root of wanted) {
      if (this.projectWatchers.has(root)) continue;
      try {
        const w = chokidar.watch(root, {
          ignoreInitial: true, followSymlinks: false, depth: 2,
          awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
        });
        w.on('all', () => this.schedule());
        w.on('error', () => {});
        this.projectWatchers.set(root, w);
      } catch { /* degrade to list()-on-demand */ }
    }
  }

  /** From the project watcher (ipc-handlers' existing sink): a change under a
   *  known project's Pages/ folder is a pages change too (review F8). */
  onProjectChange(evt: ExternalChangeEvent): void {
    const rel = evt.artifactId;
    if (typeof rel === 'string' && isUnderPagesDir(evt.projectRoot, rel)) this.schedule();
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.listAndWatch().then((pages) => this.deps.broadcast(pages)).catch(() => {});
    }, DEBOUNCE_MS);
  }

  /** list() plus keeping the per-project watchers in step with the projects
   *  that have a Pages/ folder right now. */
  async listAndWatch(): Promise<PageSummary[]> {
    const pages = await this.store.list();
    this.closeSocketsOfChangedPages(pages);
    const roots = new Set<string>();
    for (const p of pages) if (p.home.kind === 'project') roots.add(p.home.path);
    this.ensureProjectPagesWatched([...roots]);
    return pages;
  }

  /** WHY: a live socket was approved for one version of a page. When its code
   *  or its connections change underneath it (an edit through chat, a sync
   *  arrival), the socket closes; the page's frame reloads on a code change
   *  anyway, and a connection change must not keep running on the old yes.
   *  A page that disappeared closes too. The first time a page is seen only
   *  records it. */
  /** WHY: the change signature used to be recorded only when a page was listed
   *  through listAndWatch. A page whose first live connection opened before that
   *  (a remote client lists through the store directly) was then only "recorded"
   *  at its first sighting, so an edit made in between never closed the socket.
   *  Recording at the first open makes the connection's own start the baseline. */
  private async seedSignature(pageId: string): Promise<void> {
    if (this.seenSignature.has(pageId)) return;
    try { this.closeSocketsOfChangedPages(await this.store.list()); } catch { /* the connection check that follows reports a real failure */ }
  }

  private closeSocketsOfChangedPages(pages: PageSummary[]): void {
    const now = new Set<string>();
    for (const p of pages) {
      now.add(p.id);
      // Only what the MANIFEST says: whether a line is approved or has a saved
      // key moves on every Allow/Remove and is closed for separately (with the
      // right connection), so it must not close the page's other sockets here.
      const manifest = (p.connections ?? []).map(({ approved: _a, savedKey: _k, ...rest }) => rest);
      const sig = `${p.htmlStamp}|${JSON.stringify(manifest)}`;
      const before = this.seenSignature.get(p.id);
      this.seenSignature.set(p.id, sig);
      if (before !== undefined && before !== sig) this.closeLiveFor(p.id, undefined, 'This page was changed, so its live connection stopped.');
    }
    for (const id of [...this.seenSignature.keys()]) {
      if (!now.has(id)) { this.seenSignature.delete(id); this.closeLiveFor(id, undefined, 'This page is no longer in your library.'); }
    }
  }

  // ── Phase 2: connections, keys and the one door ──────────────────────────

  /**
   * Approve every line the page is still waiting on (design §4 step 8).
   *
   * Keys are stored BEFORE any approval is recorded, so a computer with no
   * keychain — where SecretsStore refuses by design — ends with nothing
   * written and a sentence the card can show (finding 11). Recording the
   * approval first would leave a page marked connected with no key behind it.
   */
  async approve(id: string, keys: Record<string, string>, opts: { remote: boolean; addresses?: Record<string, string>; folders?: Record<string, string>; ownerKey?: string; acknowledgedPrograms?: string[] }): Promise<PageApproveResult> {
    const store = this.deps.connections;
    if (!store) return { ok: false, message: 'Page connections are not available on this computer.' };
    const info = await this.store.connectionsOf(id);
    const pageKey = await this.store.approvalKeyFor(id);
    if (!info || !pageKey) return { ok: false, message: 'This page is no longer in your library.' };

    let recorded: Record<string, PageApproval>;
    try { recorded = await store.approvalsFor(pageKey); }
    catch (e) { return { ok: false, message: messageOf(e) }; }
    // A device line waiting for a yes takes the address the person allowed
    // (home-device deck, Q-address), re-checked here because the card's check
    // is only a courtesy: a crafted message must not record a website.
    const waiting: PageConnection[] = [];
    // The program file's hash NOW, per program line: a line stays approved only while its file still
    // hashes to what was recorded, so a changed file is waiting again (spec 2026-10-16).
    const programHashes = new Map<string, string | null>();
    for (const c of info.connections) {
      if (c.kind !== 'program') continue;
      // The program SET hash for a page from elsewhere (task 10); the same function the listing and the run use.
      programHashes.set(c.id, await this.store.programHashFor(id, c.file));
    }
    for (const c of info.connections) {
      const current = recorded[c.id]?.fingerprint === fingerprint(c)
        && (c.kind !== 'program' || (programHashes.get(c.id) != null && recorded[c.id]?.programHash === programHashes.get(c.id)));
      if (current) continue;
      // A program that cannot be read cannot be allowed: the person would be approving nothing.
      if (c.kind === 'program' && programHashes.get(c.id) == null) {
        return { ok: false, message: `The program file ${c.file} is missing or cannot be read, so it cannot be allowed.` };
      }
      if (c.kind !== 'device') { waiting.push(c); continue; }
      const raw = opts.addresses?.[c.id];
      const address = raw === undefined ? c.address : cleanDeviceAddress(raw);
      if (!address) return { ok: false, message: `${String(raw)} is not an address inside your home or Tailscale network, so it cannot be allowed.` };
      waiting.push({ ...c, address });
    }
    // Enforced HERE, in main, not in the card (design 3.5): the tick is only a disabled button in the renderer,
    // and `pages:approve` is open to a phone, so a crafted call could otherwise record a program approval.
    const waitingPrograms = waiting.filter((c) => c.kind === 'program');
    if (waitingPrograms.length > 0) {
      // Rule 2: a phone or remote browser never allows a program, for any page, own or shared.
      if (opts.remote) return { ok: false, reason: 'PROGRAMS_COMPUTER_ONLY', message: 'A program can only be allowed on the computer running YouCoded. Open this page there.' };
      // Rule 1: a page that came from someone else needs the acknowledgement for each of its program lines.
      if ((await this.store.trustOf(id)).foreign) {
        const acked = new Set(opts.acknowledgedPrograms ?? []);
        if (!waitingPrograms.every((c) => acked.has(c.id))) return { ok: false, reason: 'ACK_REQUIRED', message: 'Tick the box to say you trust where this page came from before allowing its program.' };
      }
    }
    if (waiting.length === 0) {
      // Nothing waits for a yes, so this is the person dismissing "code changed
      // since you allowed this" (deck 3, Q-code-change): the current code
      // becomes the approved code. The fingerprints are untouched — this can
      // never widen what the page reaches.
      const htmlHash = hashHtml(info.html);
      const restamped: Record<string, PageApproval> = {};
      for (const c of info.connections) {
        const r = recorded[c.id];
        // A session line keeps no code hash (spec 2026-10-14, §3), so dismissing
        // the note never gives it one — else the next rebuild would show the note.
        if (c.kind === 'session' || c.kind === 'program') continue;
        if (r && r.htmlHash !== htmlHash) restamped[c.id] = { ...r, htmlHash };
      }
      if (Object.keys(restamped).length > 0) {
        try { await store.recordApprovals(pageKey, restamped); }
        catch (e) { return { ok: false, message: messageOf(e) }; }
      }
      return { ok: true, pages: await this.listAndWatch() };
    }

    for (const c of waiting) {
      const target = savedKeyTarget(c);
      if (!target) continue;
      const typed = (keys?.[c.id] ?? '').trim();
      const reuseSaved = typed === '' || typed === 'saved';
      if (!reuseSaved && opts.remote) return { ok: false, message: NO_KEYS_FROM_REMOTE };
      // A Plaid key is both halves as one JSON string (the card builds it);
      // refuse half of one here rather than save something that can never work.
      if (!reuseSaved && c.kind === 'plaid' && !parseCredentials(typed)) {
        return { ok: false, message: 'Paste both the Plaid client ID and the secret to connect.' };
      }
      // A recipe's sign-in of several values arrives as one JSON object keyed by
      // part id (the card builds it); refuse a missing box rather than save a
      // sign-in that can never work.
      const parts = c.kind === 'key' ? c.parts : undefined;
      if (!reuseSaved && parts && !partsComplete(typed, parts)) {
        return { ok: false, message: `Fill in every box to sign in to ${c.kind === 'key' ? c.service : ''}.` };
      }
      try {
        if (reuseSaved) {
          const saved = await store.savedKey(target.service, target.address);
          if (!saved) {
            return { ok: false, message: `No ${target.service} key is saved on this computer yet. Add one to let this page use it.` };
          }
          // A saved sign-in is reused only by a line that places its values the
          // same way (design review 1, finding 8).
          if (partsLayout(saved.parts) !== partsLayout(parts)) {
            return { ok: false, message: `The ${target.service} sign-in saved on this computer was made for a different page. Enter it again for this one.` };
          }
        } else {
          await store.saveKey(target.service, target.address, typed, keyPlacement(c), parts);
        }
      } catch (e) { return { ok: false, message: messageOf(e) }; }
    }

    // A folder line records the folder the person chose on the card, behind the token the
    // Choose folder window gave THIS window (step 2 design §2). Checked before any approval
    // is written, so a missing folder leaves nothing half-allowed.
    const chosenFolders: Record<string, string> = {};
    for (const c of waiting) {
      if (c.kind !== 'files' || c.level !== 'folder') continue;
      const token = opts.folders?.[c.id];
      const folder = token && opts.ownerKey ? this.files.takeFolderToken(token, opts.ownerKey) : null;
      if (!folder) return { ok: false, message: 'Choose the folder this page may use, then allow it.' };
      chosenFolders[c.id] = folder;
    }

    const at = new Date().toISOString();
    const htmlHash = hashHtml(info.html);
    const fresh: Record<string, PageApproval> = {};
    for (const c of waiting) {
      // WHY '' for a session line: its approval is keyed to the manifest line,
      // not the page's code (spec 2026-10-14, §3, Q-7). An empty hash is what
      // the "code changed" check already skips (pages-store codeMovedSince).
      // A program line is keyed to its FILE, like a session line to its declaration: no code hash either.
      fresh[c.id] = {
        fingerprint: fingerprint(c), approvedAt: at, htmlHash: c.kind === 'session' || c.kind === 'program' ? '' : htmlHash,
        ...(c.kind === 'device' ? { address: c.address } : {}),
        ...(c.kind === 'program' ? { programHash: programHashes.get(c.id) ?? '' } : {}),
      };
    }
    try {
      for (const [connId, folder] of Object.entries(chosenFolders)) await store.setFolder(pageKey, connId, folder);
      await store.recordApprovals(pageKey, fresh);
    }
    catch (e) { return { ok: false, message: messageOf(e) }; }
    // WHY here: a "Create your own" copy of someone else's page stays foreign (acknowledgement, scrubbed environment)
    // until this first program approval has been recorded; after it the code is the person's own (review 1, finding 2).
    if (waitingPrograms.length > 0) await this.store.clearForeign(id).catch(() => {}); // benign: a failed clear only keeps the stricter rules on
    // A new approval (maybe a new address or key) is a new yes: sockets opened
    // on the old one close and are asked for again under the new rules.
    this.closeLiveFor(id);
    const pages = await this.listAndWatch();
    await this.pruneAgainst(pages);
    return { ok: true, pages };
  }

  /**
   * `pages:open-website` — the person said yes to "Open this website?", or the page
   * asked for a site it may open without asking (pages-finish step 1). Re-checked here,
   * whatever the screen decided: http(s) or mailto only, no user name or password in the
   * address, at most 2,000 characters. `remember` records the site for this page (never
   * for mailto); `open` is false when the asking screen opens the address itself (a
   * phone's own browser — it must open on the phone, not on this computer).
   */
  async openWebsite(id: string, url: string, remember: boolean, open: boolean): Promise<PageOpenResult> {
    const decision = decidePageOpen(url, [], [], false);
    const pageKey = await this.store.approvalKeyFor(id);
    if (decision.action === 'refuse' || !pageKey) {
      return { ok: false, message: pageKey ? 'The app does not open that kind of address.' : 'This page is no longer in your library.', pages: await this.listAndWatch() };
    }
    if (remember && decision.site && this.deps.connections) {
      try { await this.deps.connections.addOpenSite(pageKey, decision.site); }
      catch (e) { return { ok: false, message: messageOf(e), pages: await this.listAndWatch() }; }
    }
    if (open) {
      try { await (this.deps.openExternal ?? openInSystemBrowser)(decision.url); }
      // The opener's own words: an Android app refuses mailto:, a computer with no
      // mail program has nothing to open it with. Nothing else is guessed.
      catch (e) { return { ok: false, message: `The address could not be opened. ${messageOf(e)}`, pages: await this.listAndWatch() }; }
    }
    return { ok: true, pages: await this.listAndWatch() };
  }

  /** `pages:set-folder` — Page settings → Change…: an approved folder line now reaches
   *  another folder the person chose. Level and access are unchanged, so nothing is asked
   *  again; files the page held in the old folder are let go. */
  async setFolder(id: string, connectionId: string, token: string, ownerKey: string): Promise<PageSummary[]> {
    const pageKey = await this.store.approvalKeyFor(id);
    const info = await this.store.connectionsOf(id);
    const line = info?.connections.find((c) => c.id === connectionId);
    const folder = this.files.takeFolderToken(token, ownerKey);
    if (pageKey && folder && line?.kind === 'files' && line.level === 'folder' && this.deps.connections) {
      await this.deps.connections.setFolder(pageKey, connectionId, folder);
      this.files.closePage(id);
    }
    return this.listAndWatch();
  }

  /** `pages:forget-file` — Page settings → Files: the page must ask for that file again. */
  async forgetFile(id: string, connectionId: string, fileId: string): Promise<PageSummary[]> {
    const pageKey = await this.store.approvalKeyFor(id);
    if (pageKey && this.deps.connections) await this.deps.connections.forgetFile(pageKey, connectionId, fileId).catch(() => { /* benign: already gone */ });
    return this.listAndWatch();
  }

  /** `pages:forget-open-site` — links from this page to that site ask again. */
  async forgetOpenSite(id: string, site: string): Promise<PageSummary[]> {
    const pageKey = await this.store.approvalKeyFor(id);
    if (pageKey && this.deps.connections) await this.deps.connections.removeOpenSite(pageKey, site).catch(() => { /* benign: already gone */ });
    return this.listAndWatch();
  }

  /** Stop using one connection. The band goes with it: a time for a page that
   *  can no longer reach anything would be a time for nothing. */
  async removeConnection(id: string, connectionId: string): Promise<PageSummary[]> {
    const pageKey = await this.store.approvalKeyFor(id);
    if (pageKey && this.deps.connections) {
      await this.deps.connections.removeApproval(pageKey, connectionId).catch(() => { /* already gone */ });
    }
    this.freshness.delete(id);
    // The person withdrew this connection: its live sockets stop at once.
    this.closeLiveFor(id, connectionId, 'This connection was removed, so its live connection stopped.');
    return this.listAndWatch();
  }

  /**
   * The band's refresh button. Main deliberately does NOT invent a new time
   * here: the page itself re-fetches (its `youcoded.onRefresh`), and the time
   * comes from the app's own record of the last successful request, recorded
   * in `fetch()` below. So this answers with the list as it stands — a page
   * that ignores the request still shows a true time rather than a fresh one
   * it did not earn.
   */
  async refresh(_id: string): Promise<PageSummary[]> {
    return this.listAndWatch();
  }

  /** Settings › Connected accounts: every saved key and who uses it. */
  async savedKeys(): Promise<SavedPageKey[]> {
    const store = this.deps.connections;
    if (!store) return [];
    let snapshot;
    try { snapshot = await store.read(); } catch { return []; }
    const pages = await this.listAndWatch();
    const out: SavedPageKey[] = [];
    for (const id of Object.keys(snapshot.keys)) {
      const parts = splitSavedKeyId(id);
      if (!parts) continue;
      out.push({
        ...parts,
        usedBy: pages
          .filter((p) => (p.connections ?? []).some((c) => { const t = savedKeyTarget(c); return !!t && c.approved && savedKeyId(t.service, t.address) === id; }))
          .map((p) => ({ id: p.id, name: p.name })),
      });
    }
    out.sort((a, b) => a.service.localeCompare(b.service) || a.address.localeCompare(b.address));
    await this.pruneAgainst(pages);
    return out;
  }

  async deleteSavedKey(service: string, address: string): Promise<SavedPageKey[]> {
    const before = await this.listAndWatch();
    // Every page that stood on this key is paused now, so its band is stale.
    // Read that list BEFORE the delete, while the approvals still say who.
    const affected = before
      .filter((p) => (p.connections ?? []).some((c) => { const t = savedKeyTarget(c); return !!t && t.service === service && t.address === address; }))
      .map((p) => p.id);
    // Which connection of each page stood on this key, for the live sockets.
    const connectionsOn = before.flatMap((p) => (p.connections ?? [])
      .filter((c) => { const t = savedKeyTarget(c); return !!t && t.service === service && t.address === address; })
      .map((c) => ({ page: p.id, connection: c.id })));
    await this.deps.connections?.deleteSavedKey(service, address).catch(() => { /* nothing saved under that name */ });
    for (const id of affected) this.freshness.delete(id);
    for (const c of connectionsOn) this.closeLiveFor(c.page, c.connection, 'The saved key was deleted, so the live connection stopped.');
    const keys = await this.savedKeys();
    this.broadcastNow();
    return keys;
  }

  /** `pages:fetch` — §4 in full. The caller is the host frame's postMessage
   *  bridge; the credential never travels back with the answer. */
  async fetch(id: string, request: PageFetchRequest): Promise<PageFetchResult> {
    if (!(await this.gate.acquire(id))) {
      return { ok: false, reason: 'too-many-requests', message: 'This page is asking for information faster than the app will allow. It will be able to try again shortly.' };
    }
    try {
      const door = await this.doorContext(id, new AbortController().signal);
      if (!door.ok) return door.refusal;
      const doorCtx = door.ctx;
      // A socket exchange (renames and room moves on a home device) is the
      // same door with a different transport: same approvals, same rate gate,
      // its own caps and timeout (page-socket.ts).
      const result = request.socket
        ? await performPageSocket(request, { ...doorCtx, connect: this.deps.socketConnect })
        : await performPageFetch(request, { ...doorCtx, pageId: id });
      // Step 7: freshness is recorded per page AND per connection, and ONLY on
      // a 2xx (finding 12) — otherwise a page pinging an approved URL on a
      // timer could keep the band green over week-old numbers.
      this.noteFreshness(id, result.ok && result.status >= 200 && result.status < 300);
      return result;
    } finally {
      this.gate.release(id);
    }
  }

  /** `pages:run-program` — the page asked to run a program kept in its folder. Allowed only when the page
   *  lists that file, holds an APPROVED line for it, and the file on disk is the one that was approved (its
   *  SHA-256 equals the hash recorded when the person pressed Allow). The check reads the file fresh each time,
   *  so a program edited after the page opened is refused, not run. `owner` is the calling window or phone. */
  async runProgram(owner: string, id: string, file: string, input: string): Promise<PageProgramResult> {
    if (typeof file !== 'string' || typeof input !== 'string') return { ok: false, reason: 'The program name or its input was not valid.' };
    if (Buffer.byteLength(input, 'utf8') > MAX_PAGE_PROGRAM_INPUT) return { ok: false, reason: 'The input is larger than 1 MB, which is more than a program may be given.' };
    const store = this.deps.connections;
    const pageKey = await this.store.approvalKeyFor(id);
    const target = await this.store.programTarget(id, file);
    const notAllowed: PageProgramResult = { ok: false, reason: 'This page has not been allowed to run that program.' };
    if (!store || !pageKey || !target) return notAllowed;
    let records: Record<string, PageApproval>;
    try { records = await store.approvalsFor(pageKey); } catch (e) { return { ok: false, reason: messageOf(e) }; }
    const record = records[target.line.id];
    if (record?.fingerprint !== fingerprint(target.line)) return notAllowed;
    // WHY programHashFor and not the entry file's hash: for a page from elsewhere a changed HELPER must refuse the run too.
    const hash = await this.store.programHashFor(id, file);
    if (hash === null) return { ok: false, reason: 'The program file is missing, so it was not run.' };
    if (record.programHash !== hash) return { ok: false, reason: 'The program file has changed since it was allowed, so this page has to ask again before it can run it.' };
    // An imported page's program gets a trimmed environment (design 3.5); the person's own pages keep today's.
    return this.programs.run(id, owner, target.dir, file, input, { scrubEnv: (await this.store.trustOf(id)).foreign });
  }

  /** The page was closed or switched: stop what that window started for it. */
  stopPrograms(owner: string, id: string): { ok: true } {
    this.programs.stopPageOf(id, owner);
    return { ok: true };
  }

  /** Pages that are mid-way through a bank sign-in, so a second press of
   *  "Connect a bank" does not open a second browser tab. */
  private readonly plaidLinking = new Map<string, AbortController>();

  /** `pages:plaid` — the page asked the app to do one Plaid thing. The page
   *  must hold an APPROVED plaid connection (the fingerprint on disk matches),
   *  and the answer never carries a key or a bank's sign-in. Desktop only:
   *  the remote bridge does not offer it, because a bank sign-in opens a
   *  browser on this computer. */
  async plaid(id: string, raw: unknown): Promise<PlaidResult> {
    const req = cleanPlaidRequest(raw);
    if (!req) return { ok: false, op: 'status', code: 'BAD_REQUEST', message: 'The page asked Plaid for something the app does not do.' };
    const refuse = (message: string, code = 'NOT_APPROVED'): PlaidResult => ({ ok: false, op: req.op, code, message });
    const store = this.deps.connections;
    const items = this.plaidItems;
    if (!store || !items) return refuse('Bank connections are not available on this computer.', 'UNAVAILABLE');
    const info = await this.store.connectionsOf(id);
    const pageKey = await this.store.approvalKeyFor(id);
    if (!info || !pageKey) return refuse('This page is no longer in your library.');
    const c = info.connections.find((x) => x.kind === 'plaid');
    if (!c || c.kind !== 'plaid') return refuse('This page has no bank connection.');
    let records: Record<string, PageApproval>;
    try { records = await store.approvalsFor(pageKey); } catch (e) { return refuse(messageOf(e)); }
    if (records[c.id]?.fingerprint !== fingerprint(c)) return refuse('This page has not been allowed to use your banks yet.');
    const record = await store.savedKey(PLAID_SERVICE, plaidAddress(c.environment));
    const creds = parseCredentials(record ? await store.keyValue(record).catch(() => null) : null);
    if (!creds) return refuse('No Plaid keys are saved on this computer. Open the page’s connections to add them.', 'NO_KEYS');

    // Cancel stops this page's open sign-in. Starting a new one also stops the old one, so a closed browser tab can
    // never leave the Connect button stuck.
    if (req.op === 'cancel') { this.plaidLinking.get(id)?.abort(); this.plaidLinking.delete(id); return { ok: true, op: 'cancel', items: [] }; }
    const linking = req.op === 'connect' || req.op === 'reconnect';
    if (!linking && !(await this.gate.acquire(id))) return refuse('This page is asking faster than the app will allow. Try again shortly.', 'TOO_MANY');
    let mine: AbortController | undefined;
    if (linking) { this.plaidLinking.get(id)?.abort(); mine = new AbortController(); this.plaidLinking.set(id, mine); }
    try {
      const result = await runPlaid({
        env: c.environment, creds, items,
        openExternal: this.deps.openExternal ?? openPlaidLink,
        browser: req.op === 'connect' || req.op === 'reconnect' ? req.browser : undefined,
        fetchImpl: this.deps.fetchImpl,
        signal: mine?.signal,
      }, req);
      if (req.op === 'accounts') this.noteFreshness(id, result.ok && result.items.every((i) => i.ok));
      // Plaid's code only (never a key or message), so a failed connection can be diagnosed from the log.
      if (!result.ok && result.code !== 'CANCELLED') log('WARN', 'Pages', 'Plaid request failed', { op: req.op, code: result.code, env: c.environment });
      if (result.ok && req.op === 'accounts') for (const it of result.items) {
        if (!it.ok) log('WARN', 'Pages', 'Plaid bank not answering', { code: it.error?.code, bank: it.institution.name });
        // Which kinds of account each bank sent (never balances), to explain one that seems missing.
        else log('INFO', 'Pages', 'Plaid accounts', { bank: it.institution.name, types: it.accounts.map((a) => `${a.type}/${a.subtype ?? ''}`) });
      }
      // Whether each bank has sent its older purchases yet (counts and a status, never a purchase).
      if (result.ok && req.op === 'transactions') for (const it of result.items) {
        if (it.ok && it.transactions) log('INFO', 'Pages', 'Plaid purchases', { bank: it.institution.name, added: it.transactions.added.length, history: it.transactions.history ?? 'unknown', fromStart: !req.cursors?.[it.itemId] });
      }
      return result;
    } finally {
      if (linking) { if (this.plaidLinking.get(id) === mine) this.plaidLinking.delete(id); } else this.gate.release(id);
    }
  }

  /** What the one door and the live socket both need to judge a request for
   *  this page: its connections, the fingerprints the person approved, and the
   *  credential lookup. A device is reached ONLY at the address the person
   *  allowed. One with no recorded address (an approval from before addresses
   *  were kept, or a hand-edited file) is dropped from the list, so nothing
   *  matches it and the request is refused as not allowed — never sent to the
   *  suggestion. Extracted unchanged from fetch() so a live socket re-runs the
   *  very same chain on every reconnect. */
  private async doorContext(id: string, signal: AbortSignal): Promise<
    { ok: true; ctx: { connections: PageConnection[]; approved: Record<string, string>; credential: (c: PageConnection) => Promise<PageCredential | null>; signal: AbortSignal; fetchImpl?: typeof fetch; lookup?: PagesServiceDeps['lookup'] } }
    | { ok: false; refusal: PageFetchResult }
  > {
    const store = this.deps.connections;
    const info = await this.store.connectionsOf(id);
    const pageKey = await this.store.approvalKeyFor(id);
    if (!store || !info || !pageKey) {
      return { ok: false, refusal: { ok: false, reason: 'not-approved', message: 'This page is no longer in your library.' } };
    }
    let approved: Record<string, string> = {};
    let records: Record<string, PageApproval> = {};
    try {
      records = await store.approvalsFor(pageKey);
      approved = Object.fromEntries(Object.entries(records).map(([k, v]) => [k, v.fingerprint]));
    } catch (e) { return { ok: false, refusal: { ok: false, reason: 'not-approved', message: messageOf(e) } }; }
    const connections = info.connections.flatMap((c) => {
      if (c.kind !== 'device') return [c];
      const address = records[c.id]?.address;
      return address ? [withApprovedAddress(c, address)] : [];
    });
    return {
      ok: true,
      ctx: {
        connections,
        approved,
        credential: (c: PageConnection) => this.credentialFor(c),
        signal,
        fetchImpl: this.deps.fetchImpl,
        lookup: this.deps.lookup,
      },
    };
  }

  /** The live socket's access check: the shared chain, run fresh. */
  private async socketAccess(pageId: string, url: string, signal: AbortSignal): Promise<DeviceSocketAccess> {
    await this.seedSignature(pageId);
    const door = await this.doorContext(pageId, signal);
    return door.ok ? checkDeviceSocketAccess(url, door.ctx) : { ok: false, refusal: door.refusal };
  }

  /** The video's access check: the same shared chain, run fresh, for the
   *  device connection the page NAMED BY ID. The address is the one the person
   *  approved (doorContext already swapped it in) and the socket path is the
   *  profile's own, so a page chooses neither. */
  private async videoAccess(pageId: string, connectionId: string, signal: AbortSignal): Promise<DeviceSocketAccess> {
    await this.seedSignature(pageId);
    const door = await this.doorContext(pageId, signal);
    if (!door.ok) return { ok: false, refusal: door.refusal };
    const c = door.ctx.connections.find((x) => x.id === connectionId);
    if (!c || c.kind !== 'device') return { ok: false, refusal: { ok: false, reason: 'not-approved', message: 'This page has no home device connection by that name.' } };
    return checkDeviceSocketAccess(`http://${c.address}${c.videoProfile?.socketPath ?? '/api/websocket'}`, door.ctx, c.id);
  }

  private noteFreshness(id: string, succeeded: boolean): void {
    const prev = this.freshness.get(id) ?? { at: null, failed: false };
    const next: PageRefreshState = succeeded ? { at: new Date().toISOString(), failed: false } : { at: prev.at, failed: true };
    if (prev.at === next.at && prev.failed === next.failed) return;
    this.freshness.set(id, next);
    this.schedule();
  }

  /** Resolve what this connection sends. Nothing is decrypted until the host
   *  match and the method check have already passed. Each kind's own rule
   *  (page-kinds.ts) decides; app abilities and Plaid hold none for a fetch. */
  private async credentialFor(c: PageConnection): Promise<PageCredential | null> {
    return kindOf(c).credential(c, { store: this.deps.connections ?? undefined, youcodedToken: this.deps.youcodedToken, githubToken: this.deps.githubToken });
  }

  /**
   * Drop records nothing points at: approvals whose page is gone, and keys no
   * page uses (their secret goes too). Only ever called with a listing we just
   * built, and never with an empty one — an empty list is a normal transient
   * state while the Personal sync root is still appearing, and pruning against
   * it would silently revoke every grant on the machine.
   */
  private async pruneAgainst(pages: PageSummary[]): Promise<void> {
    const store = this.deps.connections;
    if (!store || pages.length === 0) return;
    const livePageKeys = new Set<string>();
    const usedKeyIds = new Set<string>();
    for (const p of pages) {
      const key = await this.store.approvalKeyFor(p.id);
      if (key) livePageKeys.add(key);
      for (const c of p.connections ?? []) { const t = savedKeyTarget(c); if (t) usedKeyIds.add(savedKeyId(t.service, t.address)); }
    }
    await store.prune(livePageKeys, usedKeyIds).catch(() => { /* housekeeping, never a user-visible failure */ });
  }

  private broadcastNow(): void {
    void this.listAndWatch().then((pages) => this.deps.broadcast(pages)).catch(() => {});
  }

  stop(): void {
    this.programs.stopAll();
    this.sockets.closeAll();
    this.videos.closeAll();
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    void this.watcher?.close().catch(() => {});
    this.watcher = null;
    this.watchedRoot = null;
    for (const w of this.projectWatchers.values()) void w.close().catch(() => {});
    this.projectWatchers.clear();
  }
}

/** A thrown store failure already carries a sentence the person can act on
 *  (an unreadable file, a busy lock, a computer with no keychain). Never
 *  replace it with a guess — docs/error-message-standards.md. */
/** True when a typed multi-part sign-in names a usable value for every part:
 *  a non-empty string of at most 1,000 characters with no line break (it would
 *  split a header), and no ':' in a Basic user name (it would move the split
 *  between name and password). Checked here, not only on the card, because the
 *  card's check is a courtesy and any caller can send this message. */
function partsComplete(typed: string, parts: ReadonlyArray<{ id: string; in: string }>): boolean {
  let v: unknown;
  try { v = JSON.parse(typed); } catch { return false; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return parts.every((p) => {
    const x = o[p.id];
    return typeof x === 'string' && x.trim() !== '' && x.length <= 1000 && !/[\r\n]/.test(x) && !(p.in === 'basic-user' && x.includes(':'));
  });
}

/** The system browser (or mail program), through the app's one checked door to the OS (safe-open.ts: web and mail
 *  addresses only), which uses Electron's shell — on the phone's headless backend, the shim that asks the Android app
 *  (the same route openPlaidLink takes). Loaded on first use so tests never touch it. WHY the door and not
 *  shell.openExternal: the 2026-10-30 security audit made it the only way main opens an address (safe-open.test.ts). */
async function openInSystemBrowser(url: string): Promise<void> {
  const { safeOpenExternal } = await import('../safe-open');
  if (!(await safeOpenExternal(url))) throw new Error('That address cannot be opened.');
}

function messageOf(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.trim() || 'The app could not save this approval.';
}

let service: PagesService | null = null;

export function initPagesService(deps: PagesServiceDeps): PagesService {
  // The assistant's page-data tools (claude-code-pages-mcp.ts) look in the same Personal Pages/ folder.
  setPersonalPagesRoot(() => { const root = deps.personalRoot(); return root ? path.join(root, PAGES_DIR) : null; });
  service?.stop();
  service = new PagesService(deps);
  service.ensureWatching();
  return service;
}

export function getPagesService(): PagesService | null { return service; }
