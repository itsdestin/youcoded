// page-share-types.ts — the request/answer rows of the pageshare:* channels, and the bridge a window (or a phone)
// calls them through (pages sharing task 16, design sections 3 and 5).
//
// WHY a file of its own: backend-contract.ts is near its size limit, and these rows belong together. `ChannelTypes`
// extends PageShareChannelTypes so a row is still found by name. Every answer is plain data; a failure is
// `{ ok: false, code, message }` where `message` is a sentence written in main, never a transport error.
//
// WHY no request carries a file path: a crafted call from a paired phone could otherwise make the computer read and
// describe any file. A file on the computer arrives as an opaque `fileToken` that main's own Open window minted; a
// phone sends the bytes (base64) through `pageshare:upload`, which mints one too. Tokens belong to the window or
// phone that got them: the owner is read from the door, never from the request.

import type { PageConnection, PageIcon } from './pages-types';

export type PageShareFailure = { ok: false; code: string; message: string; problems?: string[] };

interface PrepareAnswerOk {
  ok: true; prepId: string;
  /** Plain list for the Share popup ("Left out your saved entries"). */
  changes: string[];
  /** Folder contents that do not travel. */
  notIncluded: string[];
  /** What "Your entries" would carry. */
  entries: Array<{ key: string; count: number; /** One value, not a list: named without a number. */ single?: true }>;
  size: number; tooBig: boolean;
  largeFiles: Array<{ path: string; size: number }>;
  /** How many keys or tokens were found (they block sharing) and how many things look personal (the person is asked). */
  scan: { blocked: number; asked: number };
  /** The "asked" things themselves, so a screen can show them (review 3, finding 5). Capped in number and length by main; may be empty. */
  askedItems: AskedItemView[];
}
/** One thing in the page that looks personal: where it is and a short piece of text around it. */
export interface AskedItemView { kind: string; file: string; line: number; excerpt: string }
export type PrepareAnswer = PrepareAnswerOk | PageShareFailure;

export type PublishWho = 'everyone' | 'private';
export type PublishAnswer =
  | { ok: true; mode: 'private'; url: string; version: number; contentId: string; unchanged: boolean }
  | { ok: true; mode: 'public'; status: 'live' | 'submitted'; prUrl: string; listingUrl?: string; version: number; contentId: string; unchanged: boolean }
  | PageShareFailure;

export type PackageBytesAnswer = { ok: true; base64: string; fileName: string; version: number } | PageShareFailure;
export type SaveFileAnswer = { ok: true; fileName: string; version: number } | { ok: false; code: 'CANCELLED' | 'USE_PACKAGE_BYTES' | string; message: string };
export type ChooseFileAnswer = { ok: true; fileToken: string; fileName: string } | { ok: false; code: 'CANCELLED' | 'USE_UPLOAD' | string; message: string };
export type UploadAnswer = { ok: true; fileToken: string } | PageShareFailure;

export type InspectRequestSource = { link: string } | { fileToken: string } | { listingId: string };
interface InspectAnswerOk {
  ok: true; inspectId: string;
  name: string; description: string; version: number;
  notReviewed: true; author: string | null;
  connects: PageConnection[]; programs: Array<{ id: string; file: string }>; automations: Array<{ name: string }>;
  minApp: string; packageId: string; contentId: string; hasStarterData: boolean;
  existing?: { pageId: string; relation: 'same-content' | 'older' | 'newer' | 'different' };
}
export type InspectAnswer = InspectAnswerOk | PageShareFailure;

export type AddMode = 'add' | 'second-copy' | 'own';
export type AddAnswer =
  | { ok: true; pageId: string; slug: string; packageId: string; notesWithheld: boolean; automations: { created: string[]; problems: string[] } }
  | PageShareFailure;

export type UpdateChoiceRequest = 'update' | 'replace' | 'keep-mine' | 'keep-changes' | 'later';
export type UpdateApplyAnswer =
  | { ok: true; contentId?: string; displayVersion?: number; /** keep-changes: what the page's chat opens with */ chatMessage?: string }
  | PageShareFailure;
/** What a page's Sharing row says (pages sharing task 17, design "Changed while building" 42). Read from the page's own share
 *  record, so it is always fresh and costs one small file read.
 *  - none: never shared from here.
 *  - link: shared with a private link; `url` is that link.
 *  - public: shared in the marketplace; `url` is the listing's address; `installs` is how many people added it, or null
 *    while the marketplace's counts cannot be read (the app does not know the number, so it never invents one).
 *  `unpublished`: the page's files differ from what was last shared (the "Publish changes" row). */
export type ShareStateAnswer =
  // WHY `notYours`: a page that came from someone else cannot be shared (publish answers NOT_YOURS), so no screen offers a Share button for it.
  | { ok: true; mode: 'none'; unpublished: false; installs: null; notYours?: true }
  | { ok: true; mode: 'link' | 'public'; url: string; version: number; installs: number | null; unpublished: boolean }
  | PageShareFailure;
/** A public page as the marketplace's own list describes it (pages sharing task 22): what the listing page draws.
 *  Every part is optional-by-absence: `installs` is null when the count cannot be read; `forkedFrom` is the NAME of the page this
 *  one was made from, present only when that page is itself in the marketplace list. The format has no preview picture and no
 *  version notes, so there are none to carry. */
export interface ListingView {
  id: string; name: string; description: string; owner: string; version: number; icon: PageIcon;
  installs: number | null; connections: PageConnection[]; programs: boolean; forkedFrom?: string;
}
/** `listing: null` = the marketplace does not know this page right now (not accepted yet, or no connection and nothing saved):
 *  the screen then opens the listing's web address instead, as it did before the catalog existed. */
export type ListingAnswer = { ok: true; listing: ListingView | null } | PageShareFailure;
/** The marketplace's Pages tab. `pages: null`: the marketplace has no list of pages yet. */
export type BrowseAnswer = { ok: true; pages: ListingView[] | null; offline: boolean } | PageShareFailure;
export interface UpdateChangedEntry { pageId: string; contentId: string; changed: boolean }

export type KeepChangesAction = 'pending' | 'check' | 'keep' | 'put-back';
export type KeepChangesAnswer =
  | { ok: true; pending?: boolean; restoreAt?: number; checks?: { ok: boolean; problems: string[]; notCarriedOver: string[] } }
  | PageShareFailure;

/** The notes for the assistant that came with someone else's page. `none` = nothing to ask (the person's own page,
 *  or no notes). `changed` = waiting again because they differ from the ones last answered. */
export interface PageNotes { state: 'none' | 'waiting' | 'allowed' | 'declined'; changed: boolean; text: string; hash: string }
export type PageNotesAnswer = ({ ok: true } & PageNotes) | PageShareFailure;

/** Every pageshare:* row. The push `pageshare:update-changed` is not a row (it has no request). */
export interface PageShareChannelTypes {
  'pageshare:prepare': { request: { pageId: string }; response: PrepareAnswer };
  'pageshare:discard': { request: { prepId: string }; response: { ok: true } };
  'pageshare:publish': { request: { prepId: string; who: PublishWho; includeEntries: boolean }; response: PublishAnswer };
  'pageshare:package-bytes': { request: { prepId: string }; response: PackageBytesAnswer };
  'pageshare:save-file': { request: { prepId: string; includeEntries?: boolean }; response: SaveFileAnswer };
  'pageshare:choose-file': { request: void; response: ChooseFileAnswer };
  'pageshare:upload': { request: { base64: string }; response: UploadAnswer };
  'pageshare:inspect': { request: { source: InspectRequestSource }; response: InspectAnswer };
  'pageshare:add': { request: { inspectId: string; mode: AddMode; projectName?: string; tickedAutomations?: number[] }; response: AddAnswer };
  'pageshare:updates': { request: void; response: UpdateChangedEntry[] };
  'pageshare:state': { request: { pageId: string }; response: ShareStateAnswer };
  'pageshare:listing': { request: { pageId: string }; response: ListingAnswer };
  'pageshare:browse': { request: undefined; response: BrowseAnswer };
  'pageshare:update-apply': { request: { pageId: string; choice: UpdateChoiceRequest; contentId?: string }; response: UpdateApplyAnswer };
  'pageshare:keep-changes': { request: { pageId: string; action: KeepChangesAction }; response: KeepChangesAnswer };
  'pageshare:notes': { request: { pageId: string }; response: PageNotesAnswer };
  'pageshare:answer-notes': { request: { pageId: string; allow: boolean; hash: string }; response: { ok: true } | PageShareFailure };
}

/** What `window.claude.pageShare` offers, in a window and on a phone alike. */
export interface PageShareBridge {
  prepare(pageId: string): Promise<PrepareAnswer>;
  discard(prepId: string): Promise<{ ok: true }>;
  publish(prepId: string, who: PublishWho, includeEntries: boolean): Promise<PublishAnswer>;
  packageBytes(prepId: string): Promise<PackageBytesAnswer>;
  saveFile(prepId: string, includeEntries?: boolean): Promise<SaveFileAnswer>;
  chooseFile(): Promise<ChooseFileAnswer>;
  upload(base64: string): Promise<UploadAnswer>;
  inspect(source: InspectRequestSource): Promise<InspectAnswer>;
  add(inspectId: string, mode: AddMode, opts?: { projectName?: string; tickedAutomations?: number[] }): Promise<AddAnswer>;
  updates(): Promise<UpdateChangedEntry[]>;
  state(pageId: string): Promise<ShareStateAnswer>;
  listing(pageId: string): Promise<ListingAnswer>;
  browse(): Promise<BrowseAnswer>;
  updateApply(pageId: string, choice: UpdateChoiceRequest, contentId?: string): Promise<UpdateApplyAnswer>;
  keepChanges(pageId: string, action: KeepChangesAction): Promise<KeepChangesAnswer>;
  notes(pageId: string): Promise<PageNotesAnswer>;
  /** `hash` is the one `notes` gave: an answer about notes that have changed since is refused. */
  answerNotes(pageId: string, allow: boolean, hash: string): Promise<{ ok: true } | PageShareFailure>;
  /** The list of pages with a newer version available changed. */
  onUpdateChanged(cb: (list: UpdateChangedEntry[]) => void): () => void;
}
