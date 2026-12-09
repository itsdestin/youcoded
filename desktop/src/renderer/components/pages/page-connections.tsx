// Page connections — the words, the approval screen and the per-page list
// (Pages Phase 2; decided on two questions decks, 2026-09-19).
//
// ONE function writes the sentence for a connection, so the approval screen,
// the card's list and Settings can never describe the same access two ways.
// The wording rules come from the decks and are load-bearing:
//   - access is a plain sentence per thing reached, no levels or badges;
//   - "look-up only" is enforced by the app, so "Cannot change anything there"
//     is true — and the second half says what it does NOT stop (deck 3,
//     Q-lookup: a look-up can still carry what the page knows to that address)
//     as written — but never "read-only" or "safe" for an outside service;
//   - the whole internet is its own blunt line, never softened;
//   - Remove "stops future use", never "revokes": the app cannot take back
//     what a service already received.
import React, { useState } from 'react';
import type { PageConnection, PageConnectionStatus, PageKeyPart, PageSummary, PagesBridge } from '../../../shared/pages-types';
import { PLAID_SERVICE, plaidAddress } from '../../../shared/pages-types';
import { getCapabilities, isRemoteMode } from '../../platform';
import { isWorkbenchMode, workbenchPagesSharing } from '../../workbench-mode';
import { Button, CARD_LEVEL_2, Callout, ConsentRow, ErrorState, FieldError, SectionLabel, TextInput, Tooltip } from '../ui';
import { PageGlyph } from './page-icons';
import { cleanDeviceAddress, deviceAddressProblem } from '../../../shared/page-device-address';
import { publishPages } from './use-pages';

function bridge(): PagesBridge | undefined {
  return (window as unknown as { claude?: { pages?: PagesBridge } }).claude?.pages;
}

/** A new key is typed on the computer only (deck Q-phone): over remote access
 *  the approval says "Finish setting this up on your computer" instead of
 *  showing a key box. `?pagesPhone=1` shows that state in the workbench.
 *  WHY not exported: only this file calls it; the export was knip's one unused
 *  export that pushed the combined tree past the remote branch's lowered ratchet. */
function keysEnteredHere(): boolean {
  if (isWorkbenchMode() && new URLSearchParams(location.search).get('pagesPhone') === '1') return false;
  return !isRemoteMode();
}

/** The sentence for one connection. `what` is the main clause; `limit` is the
 *  quieter second sentence. Written to follow "This page can…". */
/** Destin chose "both facts" (deck 3, Q-lookup) over the old "Cannot send
 *  changes.", which read as "nothing about me leaves". */
const LOOKUP_LIMIT = 'Cannot change anything there. The page decides what it sends to this address.';

export function describeConnection(c: PageConnection): { what: string; limit: string } {
  switch (c.kind) {
    case 'youcoded':
      // A page may change things on YouCoded only at places it names (a
      // campaign builder: one place). The card names each one and says the
      // rest of the account is out of reach, which main enforces.
      if (c.writePaths?.length) {
        return {
          what: `Look things up on YouCoded's own service using your YouCoded sign-in, and make changes at ${c.writePaths.join(', ')}.`,
          limit: 'Nothing else on your account can be changed.',
        };
      }
      return { what: "Look things up on YouCoded's own service using your YouCoded sign-in.", limit: LOOKUP_LIMIT };
    case 'key':
      // WHY a list instead of the general sentence (pages-finish step 1, deck 1
      // Q-recipes): a service recipe names each thing the page may do there, and
      // main allows only those, so the card can say exactly that.
      if (doesOf(c).length) {
        const using = c.parts?.length ? `your ${c.service} sign-in` : `your ${c.service} key`;
        return { what: `Use ${c.service} at ${c.address} with ${using}, only to:`, limit: 'Nothing else there can be reached.' };
      }
      return c.access === 'lookup'
        ? { what: `Look things up on ${c.address} using your ${c.service} key.`, limit: LOOKUP_LIMIT }
        : { what: `Look up and change things on ${c.address} using your ${c.service} key.`, limit: 'It can do whatever that key allows.' };
    case 'public':
      // A recipe that names its paths lists them, like a key recipe.
      if (doesOf(c).length) return { what: `Read public information from ${c.address}, only to:`, limit: 'No key or sign-in is used. Nothing else there can be reached.' };
      return { what: `Read public information from ${c.address}.`, limit: 'No key or sign-in is used. The page decides what it sends to this address.' };
    case 'github':
      return c.access === 'lookup'
        ? { what: 'Look things up on GitHub using your GitHub sign-in.', limit: LOOKUP_LIMIT }
        : { what: 'Look up and change things on GitHub using your GitHub sign-in.', limit: 'That includes your repositories.' };
    case 'open':
      return { what: 'Reach any website.', limit: 'Anything shown in this page, or typed into it, could be sent anywhere.' };
    // Home-device deck (2026-10-01): one device, never the internet
    // (S-only-home), and the key is the person's own (S-key-and-control).
    case 'device': {
      const using = c.needsKey ? ` using your ${c.service} key` : '';
      // No usable address yet (the box holds something refused): name the
      // device, not an address.
      const at = c.address ? ` at ${c.address}` : '';
      const only = 'Only this one device in your home; nothing on the internet.';
      return c.access === 'lookup'
        ? { what: `Look things up on your ${c.service}${at}${using}.`, limit: `Cannot change anything there. ${only}` }
        : { what: `Look up and change things on your ${c.service}${at}${using}.`, limit: c.needsKey ? `It can do whatever that key allows. ${only}` : only };
    }
    // Finance dashboard (2026-10-05). Practice mode says so plainly, so nobody
    // thinks their real bank is reachable from a sandbox page.
    case 'plaid':
      return c.environment === 'sandbox'
        ? { what: "See Plaid's made-up practice banks, using your Plaid keys.", limit: 'Nothing real is reached.' }
        : { what: 'See balances, credit limits and due dates from banks you connect through Plaid, using your Plaid keys.', limit: 'Cannot move money. Each bank is added only when you sign in to it in your browser, and you can remove it any time.' };
    // Page start session (spec 2026-10-14, §4). The second sentence is the
    // safety: the message is shown in full and nothing is sent until Start.
    case 'session':
      return { what: 'Open a new-conversation window with a message this page writes.', limit: "You'll see the message and choose the project before anything is sent." };
    // Pages read and change chats (spec 2026-10-16, deck Q-1/Q-2). The scope is
    // named exactly as the page asked for it; the limit says what stays out of
    // reach, which main enforces: never what was said, never rename or delete.
    case 'chats': {
      const which = 'all' in c.scope ? 'your chats'
        : 'projects' in c.scope ? `your chats in ${listWords(c.scope.projects)}`
        : `your chats tagged "${c.scope.tag}"`;
      return c.access === 'lookup'
        ? { what: `See ${which}: names, dates, tags, notes, projects and models, and reopen one when you click.`, limit: 'Cannot see what was said in them, and cannot change anything.' }
        : { what: `See ${which}: names, dates, tags, notes, projects and models, reopen one when you click, and change their tags, notes and pinned or complete marks.`, limit: 'Cannot see what was said in them, rename them or delete them.' };
    }
    // Computer programs (Pages scope §9): the blunt line, like the whole
    // internet's, never softened. The limit is what the app really controls.
    case 'program':
      return { what: `Run ${c.file} on this computer.`, limit: 'It can do anything your account on this computer can.' };
    // The person's files (pages-finish step 2). The sentence names the level and
    // keeps reading and changing apart (Destin, deck 1 Q-filepick note); the second
    // half says what stays out of reach, which YouCoded enforces by doing every
    // read and write itself.
    case 'files':
      return filesWords(c);
  }
}

function filesWords(c: Extract<PageConnection, { kind: 'files' }>): { what: string; limit: string } {
  const types = c.types?.length ? ` (${listWords(c.types)} files)` : '';
  switch (c.level) {
    case 'pick':
      return c.access === 'read' ? { what: `Open a file you pick each time${types}, in the normal Open window.`, limit: 'It sees only that file, and never learns where it is kept.' }
        : c.access === 'write' ? { what: `Save a new file where you choose${types}, in the normal Save window.`, limit: 'It cannot open or change any other file.' }
        : { what: `Open a file you pick each time${types}, and save changes back to it.`, limit: 'Only that file. It never learns where it is kept.' };
    case 'remember':
      return { what: c.access === 'read' ? `Reopen files you picked before${types}, without asking again.` : `Reopen files you picked before${types} and save changes to them, without asking again.`,
        limit: 'Only files you picked in it. You can forget any of them in Page settings.' };
    case 'folder':
      return { what: c.access === 'read' ? 'See and open everything in one folder you choose.' : c.access === 'write' ? 'Save new files into one folder you choose.' : 'See, open, change, add and delete files in one folder you choose.',
        limit: 'Nothing outside that folder. Password and key files inside it are always hidden.' };
    case 'all':
      return { what: c.access === 'read' ? 'See and open any file your account on this computer can.' : 'See, open, change and delete any file your account on this computer can.',
        limit: 'Password and key files are still hidden from it.' };
  }
}

/** What reaching every file means in practice, under its sentence — the same blunt
 *  treatment as the whole internet and programs (Destin: "permissions/warnings for
 *  this need to be very clear"). */
function allFilesMeans(c: Extract<PageConnection, { kind: 'files' }>): string[] {
  return [
    'That includes your documents, photos, downloads and other apps\' files.',
    ...(c.access === 'read' ? [] : ['A change or a deletion cannot be undone by YouCoded. Keep backups of anything you cannot replace.']),
    'Use it only for a page you trust to manage your files, such as a file browser you built.',
  ];
}

/** The plain words for what a service recipe allows, each once, in the order the
 *  recipe lists them (several method + path pairs may share one sentence). Empty
 *  for a line with no recipe list. */
function doesOf(c: PageConnection): string[] {
  const rules = c.kind === 'key' || c.kind === 'public' ? c.allow ?? [] : [];
  return [...new Set(rules.map((r) => r.does))];
}

/** "a", "a and b", "a, b and c" — a page's named projects, as read aloud. */
function listWords(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** What running a program means in practice, under its sentence — the same
 *  treatment as the whole internet (review round 1, C-4), because it is the
 *  widest power a page can ask for (Pages scope §9: "explicit broad
 *  permission"; approval follows the exact version; stopping does not undo). */
const PROGRAM_MEANS = [
  'It can read and change your files, use your sign-ins, and reach the internet.',
  'Allowed for this exact version of the file. If the file changes, the page asks again.',
  'Closing the page stops it running, but cannot undo what it already did.',
];

/** What a line lets the page read that is the person's own, and the site it
 *  comes from. Null for a line that reads nothing private (public information,
 *  the whole internet, starting a conversation, a program — which is a way OUT,
 *  below). */
function privateSource(c: PageConnection): { words: string; site?: string } | null {
  switch (c.kind) {
    case 'chats': return { words: 'your chat list' };
    case 'key': return { words: `what it reads from ${c.service}`, site: splitAddress(c.address).site };
    case 'device': return c.needsKey ? { words: `what it reads from your ${c.service}`, site: c.address } : null;
    case 'github': return { words: 'what it reads from GitHub', site: 'github.com' };
    case 'youcoded': return { words: 'what it reads from your YouCoded account', site: 'youcoded' };
    case 'plaid': return { words: 'your bank balances' };
    // Reading files is private; a page that only saves new files reads nothing.
    case 'files':
      if (c.access === 'write') return null;
      return { words: c.level === 'all' ? 'your files' : c.level === 'folder' ? 'the files in the folder you chose' : 'files you open in it' };
    default: return null;
  }
}

/** Where a line lets the page send things, written to follow "could send X". */
function wayOut(c: PageConnection): { words: string; site?: string } | null {
  switch (c.kind) {
    case 'public': case 'key': { const site = splitAddress(c.address).site; return { words: `to ${site}`, site }; }
    case 'device': return { words: `to your ${c.service}`, site: c.address };
    case 'github': return { words: 'to GitHub', site: 'github.com' };
    case 'youcoded': return { words: "to YouCoded's service", site: 'youcoded' };
    case 'open': return { words: 'to any website' };
    case 'program': return { words: `anywhere, using ${c.file}` };
    default: return null;
  }
}

/** Pages scope §6, "explain combined access", made general (pages-finish deck 1,
 *  Q-combined: "Yes adds the line"). Each line alone can look harmless; a page
 *  that reads something private AND can send somewhere else could carry the one
 *  to the other. One sentence for the whole page, or null. A service reading and
 *  sending to ITSELF is not counted: that is just using it. Starting a
 *  conversation is not a way out — you see and send that message yourself. */
export function combinedRisk(all: PageConnection[], openSites: readonly string[] = []): string | null {
  // WHY remembered sites count (design review 1, finding 14): a page may open
  // them without asking, and an address can carry what the page read.
  const outs = [
    ...all.map(wayOut).filter((o): o is NonNullable<typeof o> => o !== null),
    ...openSites.map((site) => ({ words: `to ${site} (opened in your browser)`, site: splitAddress(site).site })),
  ];
  const reads = all.map(privateSource).filter((s): s is NonNullable<typeof s> => s !== null)
    .filter((s) => outs.some((o) => !o.site || o.site !== s.site));
  if (reads.length === 0) return null;
  const elsewhere = outs.filter((o) => reads.some((s) => !o.site || o.site !== s.site));
  return `Together, this page could send ${listWords([...new Set(reads.map((s) => s.words))])} ${[...new Set(elsewhere.map((o) => o.words))].join(' or ')}.`;
}

/** The combined line as the app's notice box (amber: a warning about fit, not
 *  an error). Under the list it is about, never inside one line. */
export function CombinedRisk({ connections, openSites }: { connections: PageConnection[]; openSites?: readonly string[] }) {
  const words = combinedRisk(connections, openSites);
  return words ? <div data-combined-risk><Callout tone="warning" compact>{words}</Callout></div> : null;
}

/** Extra plain lines for a device whose manifest asks for more than ordinary look-ups: a live connection
 *  (a login greeting or a "logged in" reply means the page keeps a socket open) and camera video. Only the
 *  fields that are present produce a line, so a device that asks for neither shows nothing new.
 *  WHY: both ride the approval fingerprint, so the person was approving them without being told. */
const LIVE_CONNECTION_LINE = 'Keeps a live connection open for instant updates.';
const CAMERA_VIDEO_LINE = 'Can play camera video through the app.';
function deviceExtraLines(c: PageConnection): string[] {
  if (c.kind !== 'device') return [];
  const lines: string[] = [];
  if (c.socketHello || c.socketReady) lines.push(LIVE_CONNECTION_LINE);
  if (c.videoProfile) lines.push(CAMERA_VIDEO_LINE);
  return lines;
}

/** Home-device deck, S-plain-connection: most home devices only speak the
 *  unencrypted form of web traffic, so the card says what that means rather
 *  than hiding it. Tailscale encrypts on its own, which is why the line says
 *  "your home wifi" and not "anyone". */
const DEVICE_NOT_ENCRYPTED = 'The connection to a home device is usually not encrypted. Someone already on your home wifi could see what passes between them, including the key. Over Tailscale it is encrypted.';

/** Two-label endings that are registries rather than somebody's website, so
 *  the real site is the THIRD label from the right. A short hand-kept list, not
 *  the public suffix list: bundling and updating that list is a dependency this
 *  screen does not need, and being one label too generous ("bbc.co.uk" shown as
 *  "co.uk" would be) is the failure worth avoiding. An unlisted ending simply
 *  emphasises the last two labels, which is right for nearly every address. */
const REGISTRY_ENDINGS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'sch.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.pl', 'com.sg', 'com.tr', 'com.tw', 'com.ar',
  'co.in', 'co.il', 'co.id', 'co.kr', 'co.th', 'co.za',
  'ac.in', 'net.in', 'org.in',
]);

/** The website an address really belongs to, and the rest of it.
 *  `api.openweathermap.org.evil.example` is a perfectly legal address that
 *  reads as OpenWeather at a glance (design review 1, finding 6), so the part
 *  that decides who receives the request is the part that is emphasised. */
export function splitAddress(address: string): { prefix: string; site: string } {
  const labels = address.split('.').filter(Boolean);
  if (labels.length <= 2) return { prefix: '', site: address };
  const take = REGISTRY_ENDINGS.has(labels.slice(-2).join('.')) ? 3 : 2;
  if (labels.length <= take) return { prefix: '', site: address };
  const site = labels.slice(-take).join('.');
  return { prefix: address.slice(0, address.length - site.length), site };
}

/** The address as it is read: the real website solid, everything in front of
 *  it dim. Same everywhere an address appears, so one screen never teaches a
 *  way of reading that another screen breaks. */
function Address({ address, device }: { address: string; device?: boolean }) {
  // A home device has no "real website" hiding inside it — 100.99.234.114:8123
  // split at its dots would emphasise "234.114:8123" — so it is shown whole.
  if (device) return <span data-page-address={address} className="text-fg font-medium">{address}</span>;
  const { prefix, site } = splitAddress(address);
  return (
    <span data-page-address={site}>
      {prefix && <span className="text-fg-dim">{prefix}</span>}
      <span className="text-fg font-medium">{site}</span>
    </span>
  );
}

function addressOf(c: PageConnection): string | undefined {
  return c.kind === 'key' || c.kind === 'public' || c.kind === 'device' ? c.address : undefined;
}

/** The connection's sentence, with its address rendered rather than written —
 *  the same words, only read correctly. */
function withAddress(text: string, address: string | undefined, device?: boolean): React.ReactNode {
  if (!address) return text;
  const at = text.indexOf(address);
  if (at < 0) return text;
  return <>{text.slice(0, at)}<Address address={address} device={device} />{text.slice(at + address.length)}</>;
}

/** True while any line is waiting for a yes — the page stays closed until then. */
export function needsApproval(page: PageSummary | null): boolean {
  return !!page?.connections?.some((c) => !c.approved);
}

/** What the whole internet means in practice, spelled out under its sentence
 *  (review round 1, C-4: "clearer about what the permission actually means in
 *  practice, and associated risks"). The last line is true because an
 *  open-internet page never also holds a key or sign-in (deck Q-open-mix). */
const OPEN_INTERNET_MEANS = [
  'It can load from, and send to, any site. There is no fixed list.',
  'Anything you type or paste into this page could be sent somewhere you did not choose.',
  'It still cannot see your files, your other pages, or your saved keys and sign-ins.',
  // Deck 3, Q-home-network: the protection is real but can lose a timing race
  // (net-guard.ts HONESTY LIMIT), so the line says what the app does, not a
  // guarantee.
  'YouCoded blocks it from reaching your router, your Pi and anything else on your home network.',
];

/** No glyph beside the sentence (review round 1: "remove the key symbol",
 *  "drop icon") — the words carry it. */
export function ConnectionLine({ c, children, small }: { c: PageConnectionStatus; children?: React.ReactNode; small?: boolean }) {
  const words = describeConnection(c);
  const does = doesOf(c);
  return (
    <div className="flex flex-col gap-1.5" data-page-connection={c.kind}>
      {does.length > 0 ? (<>
        {/* A recipe's allowed actions, one per line, then what stays out of reach. */}
        <div className={`${small ? 'text-xs' : 'text-sm'} text-fg-2 leading-relaxed`}>{withAddress(words.what, addressOf(c))}</div>
        <ul className={`list-disc pl-5 ${small ? 'text-xs' : 'text-sm'} text-fg-2 leading-relaxed flex flex-col gap-0.5`} data-recipe-does>
          {does.map((t) => <li key={t}>{t}</li>)}
        </ul>
        <div className={`${small ? 'text-xs' : 'text-sm'} text-fg-dim leading-relaxed`}>{words.limit}</div>
      </>) : (
      <div className={`${small ? 'text-xs' : 'text-sm'} text-fg-2 leading-relaxed`}>
        {withAddress(words.what, addressOf(c), c.kind === 'device')} <span className="text-fg-dim">{words.limit}</span>
      </div>
      )}
      {deviceExtraLines(c).map((line) => <div key={line} className={`${small ? 'text-xs' : 'text-sm'} text-fg-2 leading-relaxed`} data-device-extra>{line}</div>)}
      {children}
    </div>
  );
}

/** How to find a key: the page's author may supply the steps (they travel with
 *  the page); otherwise a general pointer. Shown as the author's words, not the
 *  app's, because the app cannot vouch for them. */
type KeyedLine = (PageConnectionStatus & { kind: 'key' | 'device' })
  // A Plaid line is keyed like the rest, under the service and address its
  // saved key lives at (pages-types plaidAddress), so the saved-key offer and
  // the storage note read the same way for it.
  | (PageConnectionStatus & { kind: 'plaid'; service: string; address: string });

function plaidKeyed(c: PageConnectionStatus & { kind: 'plaid' }): KeyedLine {
  return { ...c, service: PLAID_SERVICE, address: plaidAddress(c.environment) };
}

/** The boxes a key step shows for one line: the recipe's named parts, Plaid's
 *  two (written here until Plaid itself becomes a bundled recipe), or none for
 *  an ordinary single key. Part ids are the saved key's JSON field names, so
 *  Plaid's stay `clientId` and `secret` as main already reads them. */
function partsOf(c: KeyedLine): Array<Pick<PageKeyPart, 'id' | 'label' | 'hint' | 'secret'>> {
  if (c.kind === 'plaid') {
    const env = c.environment === 'sandbox' ? 'Sandbox' : 'Production';
    return [{ id: 'clientId', label: 'Client ID' }, { id: 'secret', label: `${env} secret`, secret: true }];
  }
  return c.kind === 'key' ? c.parts ?? [] : [];
}

/** Plaid's own dashboard page where both keys are shown. */
const PLAID_KEYS_PAGE = 'https://dashboard.plaid.com/developers/keys';
const PLAID_KEY_STEPS = (env: string) => [
  'Sign in at dashboard.plaid.com (making an account is free).',
  'Open Developers, then Keys.',
  `Copy your client ID and your ${env === 'sandbox' ? 'Sandbox' : 'Production'} secret into the two boxes below.`,
];

function KeyHelp({ c }: { c: KeyedLine }) {
  const steps = c.keyHelp?.steps ?? (c.kind === 'plaid' ? PLAID_KEY_STEPS(c.environment) : []);
  // Home-device deck, S-key-and-control: a device that names where its keys
  // are made gets a button straight there, on the address the person allowed,
  // so nobody has to find a settings screen inside Home Assistant by hand.
  // Full width (screens review, S-key: "make the open home assistant button
  // full width"), matching the stacked buttons below it.
  const openOnDevice = c.kind === 'device' && c.keyPage ? (
    <div>
      <Button
        variant="secondary"
        className="w-full"
        data-open-key-page
        onClick={() => { void window.claude.shell.openExternal(`http://${c.address}${c.keyPage}`); }}
      >
        Open {c.service}
      </Button>
    </div>
  ) : c.kind === 'plaid' ? (
    <div>
      <Button variant="secondary" className="w-full" data-open-key-page onClick={() => { void window.claude.shell.openExternal(PLAID_KEYS_PAGE); }}>
        Open Plaid's dashboard
      </Button>
    </div>
  ) : null;
  if (steps.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        <div className="text-sm text-fg-2 leading-relaxed">
          {c.kind === 'device'
            ? <>Open {c.service} and look for a section called Security, API or Access tokens. Make a new key and copy it.</>
            : <>Sign in on {c.service}'s website and look for a section called API, Developer or Integrations. Copy the key shown there.</>}
        </div>
        {openOnDevice}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div className="text-xs text-fg-dim">Where to find it, from this page's author:</div>
      <ol className="list-decimal pl-5 text-sm text-fg-2 leading-relaxed flex flex-col gap-0.5">
        {steps.map((t, i) => <li key={i}>{t}</li>)}
      </ol>
      {openOnDevice}
    </div>
  );
}

/** The folder a `files` line at `folder` level reaches, chosen on the card with the
 *  computer's own Choose folder window (pages-finish step 2). The page never names
 *  it and never sees its path: YouCoded keeps it. Shown the way the person reads it.
 *  On a phone the window cannot appear, so the card says where to finish instead —
 *  the same treatment as typing a key. Also used by Page settings to change it. */
export function FolderField({ folder, onChoose, canChoose, label = 'Choose folder…' }: {
  folder: string | undefined;
  /** Opens the computer's Choose folder window; answers why a folder was refused, if it was. */
  onChoose: () => Promise<string | undefined>;
  canChoose: boolean;
  label?: string;
}) {
  // WHY a waiting line (Destin, 2026-10-25, dev window: "seemed to get stuck loading"): the
  // folder window is the computer's own and can open behind YouCoded, so the card says what it is
  // waiting for; and a refused folder (home itself, a hidden or passwords folder) says why, instead
  // of the card silently staying as it was.
  const [choosing, setChoosing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const choose = async () => {
    setChoosing(true); setProblem(null);
    try { setProblem((await onChoose()) ?? null); }
    catch { setProblem('The folder window could not be opened.'); }
    finally { setChoosing(false); }
  };
  return (
    <div className="flex flex-col gap-1.5" data-folder-field>
      <div className={`${CARD_LEVEL_2} flex items-center gap-2 pl-3 pr-1.5 py-1.5`}>
        {/* WHY Tooltip, not title: the app draws its own hover hints (no-native-title-hints guard). */}
        <Tooltip text={folder ?? 'No folder chosen yet'} placement="bottom"><span className={`min-w-0 flex-1 truncate text-sm ${folder ? 'text-fg' : 'text-fg-muted'}`}>{folder ?? 'No folder chosen yet'}</span></Tooltip>
        {canChoose && <Button variant="secondary" size="sm" disabled={choosing} onClick={() => { void choose(); }}>{choosing ? 'Choosing…' : folder ? 'Change…' : label}</Button>}
      </div>
      {choosing && <div className="text-xs text-fg-muted leading-relaxed" data-folder-waiting>Choose the folder in the window that opened. If you can't see it, it may be behind YouCoded.</div>}
      {problem && <div className="text-xs text-destructive-fg leading-relaxed" data-folder-problem>{problem}</div>}
      {!canChoose && <div className="text-xs text-fg-muted leading-relaxed">Choose the folder on your computer: the folder window cannot open on a phone.</div>}
    </div>
  );
}

/** The address box on a device line (home-device deck, Q-address): the page
 *  suggests, the person may change it before allowing. Checked as they type
 *  with the same rule main applies, so a refusal is explained here instead of
 *  arriving later as a failed Allow. */
function DeviceAddressField({ c, value, onChange }: { c: PageConnectionStatus & { kind: 'device' }; value: string; onChange: (v: string) => void }) {
  const ok = cleanDeviceAddress(value) !== null;
  return (
    <div className="flex flex-col gap-1.5" data-device-address-field>
      <label className="text-xs text-fg-dim" htmlFor={`device-address-${c.id}`}>
        Where your {c.service} is. Change this if yours is at a different address.
      </label>
      <TextInput
        id={`device-address-${c.id}`}
        size="sm"
        autoComplete="off"
        spellCheck={false}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={!ok}
        className="select-text"
      />
      {/* WHY FieldError (final review; guide "Status and notices": a short error line under a
          field is the notice box in miniature): this was plain grey text, unlike every other
          field's error line. FieldError keeps the words grey and puts the red in the box. */}
      {!ok && <FieldError as="div" size="2xs">{deviceAddressProblem(value)}</FieldError>}
      <div className="text-xs text-fg-muted leading-relaxed" data-device-not-encrypted>{DEVICE_NOT_ENCRYPTED}</div>
    </div>
  );
}

/** Shown IN PLACE OF the page until every line is approved (decks Q-own-pages,
 *  S-change, S-key-entry). Same card species as the library's welcome card;
 *  actions stack full width, primary over secondary, like the app's dialogs.
 *
 *  TWO STEPS when a key must be typed (review round 1, C-1: "the explanation of
 *  the permission and the key entry are kinda separate things… just have a
 *  continue button, then a second page that has instructions for how to find
 *  the relevant key"): step 1 is what the page may do, step 2 is the key. */
export function PageApproval({ page, onNotNow }: { page: PageSummary; onNotNow: () => void }) {
  // Sharing deck, screen 5 (design stage): which drawn warning a picture shows (workbench-only switch; null in the real app).
  const fr = workbenchPagesSharing();
  const frDesign = fr?.design.startsWith('firstrun-') ? fr.design.slice(-1) : null;
  // Round 2 (2026-12-09): the one chosen design, the tick INSIDE the yellow box; `ticked` is the picture with it given.
  const frR2 = fr?.design === 'r2-firstrun';
  const [understood, setUnderstood] = useState(frR2 && fr?.state === 'ticked');
  // WHY only the program line in the designs: the warning is about the program, so the picture shows it alone.
  const all = frDesign || frR2 ? (page.connections ?? []).filter((c) => c.kind === 'program') : (page.connections ?? []);
  const asking = all.filter((c) => !c.approved);
  const already = all.filter((c) => c.approved);
  // A re-ask after an edit shows what was already allowed too, so the new line
  // is read in context; the first ask has nothing approved yet.
  const isChange = already.length > 0;
  // `?pagesStep=keys` opens the key step directly in the workbench, so it is
  // a screen of its own (shoot) rather than only reachable by clicking.
  const [step, setStep] = useState<'what' | 'keys' | 'warn'>(() =>
    frDesign === 'c' && fr?.state === 'warn' ? 'warn'
    : isWorkbenchMode() && new URLSearchParams(location.search).get('pagesStep') === 'keys' ? 'keys' : 'what');
  const [keys, setKeys] = useState<Record<string, string>>({});
  // A service that signs in with several values (Plaid's client ID and secret,
  // an Apple ID and app password): one box per part, joined into the one saved
  // key here once every box is filled.
  // WHY general (pages-finish step 1, recipes): this was Plaid's own pair of
  // boxes; any recipe may now name its parts, so no service needs its own step.
  const [partValues, setPartValues] = useState<Record<string, Record<string, string>>>({});
  const setPart = (c: KeyedLine, part: string, v: string) => setPartValues((m) => {
    const next = { ...(m[c.id] ?? {}), [part]: v };
    const all = partsOf(c);
    setKeys((k) => ({ ...k, [c.id]: all.every((p) => (next[p.id] ?? '').trim()) ? JSON.stringify(Object.fromEntries(all.map((p) => [p.id, next[p.id].trim()]))) : '' }));
    return { ...m, [c.id]: next };
  });
  const [differentKey, setDifferentKey] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  // Allowing can fail where nothing is wrong with the page: a computer with no
  // keychain, where the secrets store refuses by design and NO approval is
  // recorded (design review 1, finding 11). Before this, the button simply
  // un-greyed and the screen stayed — which reads as "nothing happened".
  const [failure, setFailure] = useState<string | null>(null);
  const here = keysEnteredHere();
  // Home-device deck, Q-address: each device line's address as the person has
  // it right now, starting from the page's suggestion.
  const [addresses, setAddresses] = useState<Record<string, string>>(() =>
    Object.fromEntries(asking.filter((c) => c.kind === 'device').map((c) => [c.id, (c as { address: string }).address])));

  // A device line with its address replaced by the one being typed, so the
  // sentence, the key step and the Open button all name the device that will
  // actually be allowed — never the suggestion the person already changed.
  // An address that is not allowed becomes '' rather than the typed text, so
  // the sentence never reads "…at evil.example.com… only this one device in
  // your home" while the box is showing why that address is refused.
  const asTyped = (c: PageConnectionStatus): PageConnectionStatus =>
    c.kind === 'device' && addresses[c.id] !== undefined ? { ...c, address: cleanDeviceAddress(addresses[c.id]) ?? '' } : c;
  const shown = asking.map(asTyped);
  const addressesOk = shown.every((c) => c.kind !== 'device' || cleanDeviceAddress(addresses[c.id]) !== null);
  // pages-finish step 2: the folder each folder-level files line will reach, as a
  // token main keeps the path behind, plus how the person reads it. Allow waits
  // until every such line has one.
  const [folders, setFolders] = useState<Record<string, { token: string; display: string }>>({});
  const folderLines = shown.filter((c) => c.kind === 'files' && c.level === 'folder');
  const foldersOk = folderLines.every((c) => !!folders[c.id]);
  // The Android app's own pages cannot use files yet (card #203): its files are the phone's,
  // which need Android's own permissions. Said on the button, like "Finish on your computer".
  const filesUnavailable = shown.some((c) => c.kind === 'files') && !getCapabilities().pageFiles;
  const chooseFolder = async (id: string): Promise<string | undefined> => {
    const r = await bridge()?.chooseFolder?.();
    if (r?.ok) { setFolders((m) => ({ ...m, [id]: { token: r.token, display: r.display } })); return undefined; }
    return r && 'message' in r ? r.message : undefined;
  };

  const keyLines: KeyedLine[] = shown.flatMap((c): KeyedLine[] =>
    c.kind === 'key' || (c.kind === 'device' && c.needsKey) ? [c as KeyedLine] : c.kind === 'plaid' ? [plaidKeyed(c)] : []);
  // A saved key is kept per service AND address, so it is only offered while
  // the device is still at the address it was saved for.
  const suggested = (id: string) => {
    const a = asking.find((x) => x.id === id);
    return a?.kind === 'device' ? a.address : undefined;
  };
  const savedHere = (c: KeyedLine) => !!c.savedKey && (c.kind !== 'device' || c.address === suggested(c.id));
  const toType = keyLines.filter((c) => !savedHere(c) || differentKey[c.id]);
  const missingKey = toType.some((c) => !(keys[c.id] ?? '').trim());

  const allow = async () => {
    const b = bridge();
    if (!b?.approve) return;
    setBusy(true);
    setFailure(null);
    const sent: Record<string, string> = {};
    for (const c of keyLines) sent[c.id] = toType.some((t) => t.id === c.id) ? keys[c.id].trim() : 'saved';
    const sentAddresses: Record<string, string> = {};
    for (const c of shown) if (c.kind === 'device') sentAddresses[c.id] = c.address;
    const sentFolders = Object.fromEntries(Object.entries(folders).map(([id, f]) => [id, f.token]));
    try {
      const r = await b.approve(page.id, sent, sentAddresses, sentFolders);
      // On a yes the host replaces this screen with the page itself, so the
      // button stays "Allowing…" rather than flicking back to Allow for the
      // frame or two in between — which would invite a second press.
      if (r.ok) { publishPages(r.pages); return; }
      setFailure(r.message);
    } catch {
      // The reason is not known here, so none is claimed — Retry is the offer.
      setFailure("Allowing this page didn't finish.");
    }
    setBusy(false);
  };

  const failureState = failure === null ? null : (
    <ErrorState variant="inline" message={failure} onRetry={() => { void allow(); }} />
  );

  const shell = (children: React.ReactNode) => (
    <div className="scroll-mask absolute inset-0 overflow-y-auto flex items-center justify-center max-sm:items-start p-4 select-none" data-page-approval={step}>
      <div className="w-full max-w-xl bg-panel border border-edge rounded-lg p-5 sm:p-6 flex flex-col gap-4">{children}</div>
    </div>
  );
  const heading = (eyebrow: string, title: string) => (
    <div className="flex items-center gap-3">
      <span aria-hidden="true" className="shrink-0 inline-flex w-10 h-10 rounded-md bg-inset border border-edge-dim items-center justify-center text-fg-2">
        <PageGlyph icon={page.icon} customIcon={page.customIcon} className="w-5 h-5" />
      </span>
      <div className="min-w-0">
        {/* WHY SectionLabel, not the old spaced-caps eyebrow (labels batch,
            guide: no spaced capitals — decisions H-3/L-1…L-4). */}
        <SectionLabel>{eyebrow}</SectionLabel>
        <h3 className="text-base font-semibold text-fg leading-snug">{title}</h3>
      </div>
    </div>
  );

  const WARNING = 'Nobody has reviewed this page. Its program can do whatever you can do on this computer.';
  // Design C: the warning gets a card of its own, after the permissions, with the tick and the Allow button.
  if (step === 'warn') {
    return shell(<>
      {heading('One more thing', 'Before you run its program')}
      <Callout tone="warning" title="Not reviewed">{WARNING}</Callout>
      <ConsentRow checked={understood} onChange={setUnderstood}>I understand, and I trust who sent this page.</ConsentRow>
      <div className="flex flex-col gap-2">
        <Button variant="primary" disabled={!understood} onClick={() => { void allow(); }} className="w-full">Allow and open</Button>
        <Button variant="secondary" onClick={() => setStep('what')} className="w-full">Back</Button>
      </div>
    </>);
  }

  if (step === 'keys') {
    const names = toType.map((c) => c.service);
    // A recipe that signs in with named parts (an Apple ID and a password) is a
    // sign-in to the person, not "a key".
    const signIn = toType.length === 1 && toType[0].kind === 'key' && partsOf(toType[0]).length > 0;
    return shell(<>
      {heading('One more step', signIn ? `Sign in to ${names[0]}` : names.length === 1 ? `Add your ${names[0]} key` : 'Add your keys')}
      {toType.map((c) => (
        <div key={c.id} className="flex flex-col gap-3" data-page-key-step={c.service}>
          {toType.length > 1 && <div className="text-sm font-medium text-fg">{c.service}</div>}
          <KeyHelp c={c} />
          {partsOf(c).length > 0 ? partsOf(c).map((p) => (
            // Guide "Text and numbers": a box's name above it, its grey words under it.
            <div key={p.id} className="flex flex-col gap-1.5" data-key-part={p.id}>
              <label htmlFor={`key-part-${c.id}-${p.id}`} className="text-xs font-medium text-fg">{p.label}</label>
              <TextInput
                id={`key-part-${c.id}-${p.id}`}
                type={p.secret ? 'password' : 'text'}
                autoComplete="off"
                spellCheck={false}
                value={partValues[c.id]?.[p.id] ?? ''}
                onChange={(e) => setPart(c, p.id, e.target.value)}
                className="select-text"
              />
              {p.hint && <div className="text-xs text-fg-muted leading-relaxed">{p.hint}</div>}
            </div>
          )) : (
          <TextInput
            type="password"
            autoComplete="off"
            aria-label={`Your ${c.service} key`}
            placeholder={`Paste your ${c.service} key`}
            value={keys[c.id] ?? ''}
            onChange={(e) => setKeys((m) => ({ ...m, [c.id]: e.target.value }))}
            className="select-text"
          />
          )}
        </div>
      ))}
      {/* Review round 2, D-2: "page never sees it" read as nonsense to someone
          pasting a key precisely so the page can use it. This says what is true
          of the storage instead: SecretsStore encrypts with the OS keychain,
          refuses a plaintext fallback, and lives in per-install app data that
          sync never touches. The key does leave the machine — to its own
          service — so that is said too, never "not accessible to anyone". */}
      <div className="text-xs text-fg-muted leading-relaxed" data-key-storage-note>
        {signIn ? 'These are' : 'Your key is'} stored encrypted on this computer only. {signIn ? "They aren't" : "It isn't"} backed up or synced, and YouCoded sends {signIn ? 'them' : 'it'} only to {toType.length === 1 ? <Address address={toType[0].address} device={toType[0].kind === 'device'} /> : 'the service it belongs to'}.
      </div>
      {failureState}
      <div className="flex flex-col gap-2">
        <Button variant="primary" onClick={() => { void allow(); }} disabled={busy || missingKey} className="w-full">
          {busy ? 'Allowing…' : 'Allow and open'}
        </Button>
        <Button variant="secondary" onClick={() => setStep('what')} className="w-full">Back</Button>
      </div>
    </>);
  }

  return shell(<>
    {/* "connect" only when something on the list is out on the network; a page that
        asks for files or app abilities alone "wants access" (pages-finish step 2). */}
    {heading(isChange ? 'This page changed' : 'Before this page opens', isChange ? `${page.name} wants additional permissions` : asking.some((c) => c.kind !== 'files' && c.kind !== 'session' && c.kind !== 'chats' && c.kind !== 'program') ? `${page.name} wants to connect` : `${page.name} wants access`)}

    {/* Design A: the warning first, across the card. */}
    {frDesign === 'a' && <Callout tone="warning" title="Not reviewed">{WARNING}</Callout>}
    <div className="flex flex-col gap-2">
      <div className="text-xs text-fg-dim">This page would be able to:</div>
      {/* Two boxes on a re-ask, one under each label (review round 3, E-2):
          the new permissions, then what was already allowed. A first ask has
          only the one box and no labels. */}
      {/* WHY: kept a plain div, not SectionLabel — this "New" marker needs
          text-fg (not SectionLabel's fixed text-fg-muted) to stand out
          against "Already allowed" below it. Just drops the spaced-caps
          eyebrow (labels batch, guide: no spaced capitals). */}
      {isChange && <div className="text-xs font-medium text-fg" data-new-label>New</div>}
      <div className="rounded-lg border border-edge bg-inset/40 p-3 flex flex-col gap-3">
        {shown.map((c) => (
          <ConnectionLine key={c.id} c={c}>
            {c.kind === 'open' && (
              <ul className="list-disc pl-5 text-xs text-fg-muted leading-relaxed flex flex-col gap-0.5" data-open-internet-means>
                {OPEN_INTERNET_MEANS.map((t) => <li key={t}>{t}</li>)}
              </ul>
            )}
            {c.kind === 'program' && (
              <ul className="list-disc pl-5 text-xs text-fg-muted leading-relaxed flex flex-col gap-0.5" data-program-means>
                {PROGRAM_MEANS.map((t) => <li key={t}>{t}</li>)}
              </ul>
            )}
            {c.kind === 'device' && (
              <DeviceAddressField c={c} value={addresses[c.id] ?? ''} onChange={(v) => setAddresses((m) => ({ ...m, [c.id]: v }))} />
            )}
            {c.kind === 'files' && c.level === 'folder' && (
              <FolderField folder={folders[c.id]?.display} canChoose={here} onChoose={() => chooseFolder(c.id)} />
            )}
            {c.kind === 'files' && c.level === 'all' && (
              <ul className="list-disc pl-5 text-xs text-fg-muted leading-relaxed flex flex-col gap-0.5" data-all-files-means>
                {allFilesMeans(c).map((t) => <li key={t}>{t}</li>)}
              </ul>
            )}
            {(() => {
              const k = keyLines.find((x) => x.id === c.id);
              return k && savedHere(k) ? (
                <div className="flex items-center gap-2 text-xs text-fg-muted" data-saved-key-offer>
                  <span>{differentKey[c.id] ? `You'll paste a different ${k.service} key next.` : `Uses your saved ${k.service} key.`}</span>
                  {here && (
                    <Button variant="secondary" size="sm" onClick={() => setDifferentKey((m) => ({ ...m, [c.id]: !m[c.id] }))}>
                      {differentKey[c.id] ? 'Use the saved key' : 'Use a different key'}
                    </Button>
                  )}
                </div>
              ) : null;
            })()}
          </ConnectionLine>
        ))}
      </div>
      {isChange && (
        <div className="flex flex-col gap-2 pt-1" data-already-allowed>
          <SectionLabel>Already allowed</SectionLabel>
          <div className="rounded-lg border border-edge bg-inset/40 p-3 flex flex-col gap-3">
            {already.map((c) => <ConnectionLine key={c.id} c={c} small />)}
          </div>
        </div>
      )}
      {/* WHY over the whole list, not under the chats line (pages-finish deck 1,
          Q-combined): the risk is two lines together, any two, so it is said
          once about the page — and on a re-ask it counts what was already
          allowed, because the new line may be the second half. */}
      <CombinedRisk connections={shown.concat(already)} openSites={page.openSites} />
    </div>

    {failureState}

    {/* Design B: the warning sits with the Allow button as a tick that must be given. */}
    {frR2 && (
      <Callout tone="warning" title="Not reviewed">
        <div className="flex flex-col gap-3">
          <div>Nobody has reviewed this program. It can do anything you can do on this computer.</div>
          <ConsentRow checked={understood} onChange={setUnderstood}>I understand, and I trust where this page came from.</ConsentRow>
        </div>
      </Callout>
    )}

    {frDesign === 'b' && (<>
      <Callout tone="warning" title="Not reviewed">{WARNING}</Callout>
      <ConsentRow checked={understood} onChange={setUnderstood}>I understand, and I trust who sent this page.</ConsentRow>
    </>)}

    <div className="flex flex-col gap-2">
      {/* On the phone a key cannot be typed (deck Q-phone). The button sits where
          Allow would, greyed, with the reason under it (review round 1, C-5). */}
      {filesUnavailable ? (
        <Button variant="primary" disabled className="w-full h-auto" data-files-not-on-android>
          <span className="flex flex-col items-center gap-0.5 py-1 whitespace-normal text-center">
            <span>Not available on the Android app yet</span>
            <span className="text-2xs opacity-80">Pages can't use files on the phone yet. Open this page in YouCoded on your computer.</span>
          </span>
        </Button>
      ) : toType.length > 0 && !here ? (
        // The reason sits INSIDE the greyed button (review round 2, D-6), so
        // the one control where Allow would be carries its own explanation.
        <Button variant="primary" disabled className="w-full h-auto" data-finish-on-computer>
          <span className="flex flex-col items-center gap-0.5 py-1 whitespace-normal text-center">
            <span>Finish on your computer</span>
            <span className="text-2xs opacity-80">Adding a key isn't supported on the phone yet. Open this page on your computer to set it up.</span>
          </span>
        </Button>
      ) : toType.length > 0 ? (
        <Button variant="primary" onClick={() => setStep('keys')} disabled={!addressesOk || !foldersOk} className="w-full">Continue</Button>
      ) : (
        // Guide "Buttons": a disabled control says why — here, in a hover hint, like an
        // action waiting on a tick box.
        <Tooltip text={!foldersOk ? 'Choose the folder first' : ''} placement="top">
          <Button variant="primary" onClick={() => { if (frDesign === 'c') setStep('warn'); else void allow(); }} disabled={busy || !addressesOk || !foldersOk || ((frDesign === 'b' || frR2) && !understood)} className="w-full">
            {frDesign === 'c' ? 'Continue' : busy ? 'Allowing…' : 'Allow and open'}
          </Button>
        </Tooltip>
      )}
      <Button variant="secondary" onClick={onNotNow} className="w-full">Not now</Button>
    </div>
  </>);
}
