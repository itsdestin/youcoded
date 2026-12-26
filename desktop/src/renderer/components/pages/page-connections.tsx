// Page connections: the words, the approval screen and the per-page list. ONE function writes
// the sentence, so every surface describes access the same way. Wording rules are load-bearing:
// plain sentences, no levels or badges; "Cannot change anything there" plus what it does NOT
// stop, never "read-only"/"safe" for an outside service; the whole internet gets its own blunt
// line; Remove "stops future use", never "revokes".
import React, { useState } from 'react';
import type { PageConnection, PageConnectionStatus, PageKeyPart, PageSummary } from '../../../shared/pages-types';
import { PLAID_SERVICE, plaidAddress } from '../../../shared/pages-types';
import { getCapabilities, isAndroid, isRemoteMode } from '../../platform';
import { isWorkbenchMode } from '../../workbench-mode';
import { foreignPageNeedsWall, OPENS_ON_COMPUTER_MESSAGE } from '../wall/use-wall-frame';
import { Button, CARD_LEVEL_2, Callout, ConsentRow, ErrorState, FieldError, SectionLabel, TextInput, Tooltip } from '../ui';
import { PageGlyph } from './page-icons';
import { cleanDeviceAddress, deviceAddressProblem } from '../../../shared/page-device-address';
import { publishPages } from './use-pages';
import { pagesBridge as bridge } from './pages-bridge';

/** Keys, programs and folders are set up on the computer only. WHY Android too: the app's own page on the phone reaches
 *  its backend the way a paired phone does, so main refuses a key or a program from it; the card must not offer them.
 *  `?pagesPhone=1` shows the phone state. */
export function setUpHere(): boolean {
  if (isWorkbenchMode() && new URLSearchParams(location.search).get('pagesPhone') === '1') return false;
  return !isRemoteMode() && !isAndroid();
}

/** `what` is the main clause ("This page can…"); `limit` says both facts. */
const LOOKUP_LIMIT = 'Cannot change anything there. The page decides what it sends to this address.';

export function describeConnection(c: PageConnection): { what: string; limit: string } {
  switch (c.kind) {
    case 'youcoded':
      // `writePaths`: the only places the page may change things; main enforces it.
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
    case 'device': {
      const using = c.needsKey ? ` using your ${c.service} key` : '';
      // No usable address yet: name the device only.
      const at = c.address ? ` at ${c.address}` : '';
      const only = 'Only this one device in your home; nothing on the internet.';
      return c.access === 'lookup'
        ? { what: `Look things up on your ${c.service}${at}${using}.`, limit: `Cannot change anything there. ${only}` }
        : { what: `Look up and change things on your ${c.service}${at}${using}.`, limit: c.needsKey ? `It can do whatever that key allows. ${only}` : only };
    }
    // Practice mode says so, so nobody thinks a real bank is reachable.
    case 'plaid':
      return c.environment === 'sandbox'
        ? { what: "See Plaid's made-up practice banks, using your Plaid keys.", limit: 'Nothing real is reached.' }
        : { what: 'See balances, credit limits and due dates from banks you connect through Plaid, using your Plaid keys.', limit: 'Cannot move money. Each bank is added only when you sign in to it in your browser, and you can remove it any time.' };
    // The second sentence is the safety: nothing is sent until Start.
    case 'session':
      return { what: 'Open a new-conversation window with a message this page writes.', limit: "You'll see the message and choose the project before anything is sent." };
    // The limit names what main enforces.
    case 'chats': {
      const which = 'all' in c.scope ? 'your chats'
        : 'projects' in c.scope ? `your chats in ${listWords(c.scope.projects)}`
        : `your chats tagged "${c.scope.tag}"`;
      return c.access === 'lookup'
        ? { what: `See ${which}: names, dates, tags, notes, projects and models, and reopen one when you click.`, limit: 'Cannot see what was said in them, and cannot change anything.' }
        : { what: `See ${which}: names, dates, tags, notes, projects and models, reopen one when you click, and change their tags, notes and pinned or complete marks.`, limit: 'Cannot see what was said in them, rename them or delete them.' };
    }
    case 'inbox':
      return { what: 'See what is waiting in your Inbox: the questions your chats ask, the names of finished chats, their projects and how long each has waited.', limit: 'Cannot answer for you, and never sees the command or file behind a permission request.' };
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
export function doesOf(c: PageConnection): string[] {
  const rules = c.kind === 'key' || c.kind === 'public' ? c.allow ?? [] : [];
  return [...new Set(rules.map((r) => r.does))];
}

/** "a", "a and b", "a, b and c" — a page's named projects, as read aloud. */
function listWords(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The widest permission a page can ask for gets its meaning spelled out. */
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
    case 'inbox': return { words: 'what is waiting in your Inbox' };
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

/** A live connection and camera video ride the approval fingerprint, so they are stated. */
const LIVE_CONNECTION_LINE = 'Keeps a live connection open for instant updates.';
const CAMERA_VIDEO_LINE = 'Can play camera video through the app.';
function deviceExtraLines(c: PageConnection): string[] {
  if (c.kind !== 'device') return [];
  const lines: string[] = [];
  if (c.socketHello || c.socketReady) lines.push(LIVE_CONNECTION_LINE);
  if (c.videoProfile) lines.push(CAMERA_VIDEO_LINE);
  return lines;
}

/** Most home devices speak unencrypted web traffic. */
const DEVICE_NOT_ENCRYPTED = 'The connection to a home device is usually not encrypted. Someone already on your home wifi could see what passes between them, including the key. Over Tailscale it is encrypted.';

/**
 * Two-label registry endings, so the real site is the third label. A short hand list, not the
 * public suffix list.
 */
const REGISTRY_ENDINGS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'sch.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'com.br', 'com.cn', 'com.hk', 'com.mx', 'com.pl', 'com.sg', 'com.tr', 'com.tw', 'com.ar',
  'co.in', 'co.il', 'co.id', 'co.kr', 'co.th', 'co.za',
  'ac.in', 'net.in', 'org.in',
]);

/**
 * The part that decides who receives the request is emphasised: `x.org.evil.example` must not
 * read as x.
 */
export function splitAddress(address: string): { prefix: string; site: string } {
  const labels = address.split('.').filter(Boolean);
  if (labels.length <= 2) return { prefix: '', site: address };
  const take = REGISTRY_ENDINGS.has(labels.slice(-2).join('.')) ? 3 : 2;
  if (labels.length <= take) return { prefix: '', site: address };
  const site = labels.slice(-take).join('.');
  return { prefix: address.slice(0, address.length - site.length), site };
}

function Address({ address, device }: { address: string; device?: boolean }) {
  // A device address is shown whole: splitting an IP at dots would emphasise "0.50:8123".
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

function withAddress(text: string, address: string | undefined, device?: boolean): React.ReactNode {
  if (!address) return text;
  const at = text.indexOf(address);
  if (at < 0) return text;
  return <>{text.slice(0, at)}<Address address={address} device={device} />{text.slice(at + address.length)}</>;
}

export function needsApproval(page: PageSummary | null): boolean {
  return !!page?.connections?.some((c) => !c.approved);
}

/** The last line holds because an open-internet page never also has a key or sign-in. */
const OPEN_INTERNET_MEANS = [
  'It can load from, and send to, any site. There is no fixed list.',
  'Anything you type or paste into this page could be sent somewhere you did not choose.',
  'It still cannot see your files, your other pages, or your saved keys and sign-ins.',
  // Says what the app does, not a guarantee: the block can lose a timing race (net-guard.ts).
  'YouCoded blocks it from reaching your router, your Pi and anything else on your home network.',
];

/** No glyph beside the sentence: the words carry it. */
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

/** Key-finding steps are the page author's words, not the app's. */
type KeyedLine = (PageConnectionStatus & { kind: 'key' | 'device' })
  // A Plaid line is keyed like the rest (pages-types plaidAddress).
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

// What a person has to know before fetching Plaid keys (plaid.com/docs/account/billing, read 2026-12-22).
const PLAID_ABOUT = (env: string) => env === 'sandbox'
  ? 'Plaid is a service for developers that connects apps to banks. These Sandbox keys are free and show made-up test banks, not yours.'
  : 'Plaid is a service for developers that connects apps to banks. An account is free, but to read your real banks you must first apply to Plaid for access. It has a limited free trial in the US and Canada and charges beyond that.';

function KeyHelp({ c }: { c: KeyedLine }) {
  const steps = c.keyHelp?.steps ?? (c.kind === 'plaid' ? PLAID_KEY_STEPS(c.environment) : []);
  // A device that names its key page gets a button to it, on the allowed address.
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
      {c.kind === 'plaid' && <p className="text-xs text-fg-2 leading-relaxed">{PLAID_ABOUT(c.environment)}</p>}
      {/* The author is named only for steps the page really came with. */}
      <div className="text-xs text-fg-dim">{c.keyHelp?.steps ? "Where to find it, from this page's author:" : 'Where to find it:'}</div>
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

/** Checked as typed with main's rule, so a refusal is explained here. */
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
      {!ok && <FieldError as="div" size="2xs">{deviceAddressProblem(value)}</FieldError>}
      <div className="text-xs text-fg-muted leading-relaxed" data-device-not-encrypted>{DEVICE_NOT_ENCRYPTED}</div>
    </div>
  );
}

/**
 * Shown IN PLACE OF the page until every line is approved. When a key must be typed there are
 * two steps: what the page may do, then the key.
 */
export function PageApproval({ page, onNotNow, startAddresses }: { page: PageSummary; onNotNow: () => void; startAddresses?: Record<string, string> }) {
  const all = page.connections ?? [];
  // WHY (pages sharing, approved first-run warning): a page that came from someone else asks for one tick before its program may run;
  // the person's own pages never do (nothing here says "nobody has reviewed" about a page the assistant just made for them).
  // Main enforces it too (`ACK_REQUIRED`), so this is the screen showing the rule, not the rule.
  const [understood, setUnderstood] = useState(false);
  const asking = all.filter((c) => !c.approved);
  const already = all.filter((c) => c.approved);
  // A re-ask also shows what was already allowed.
  const isChange = already.length > 0;
  // A program allowed before whose file has changed since (only these, or among new things).
  const changedPrograms = asking.flatMap((c) => (c.kind === 'program' && c.changed ? [c.file] : []));
  const onlyChanged = changedPrograms.length > 0 && changedPrograms.length === asking.length;
  // `?pagesStep=keys` opens the key step directly (a `shoot` screen).
  const [step, setStep] = useState<'what' | 'keys'>(() =>
    isWorkbenchMode() && new URLSearchParams(location.search).get('pagesStep') === 'keys' ? 'keys' : 'what');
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
  // Allowing can fail with no keychain (no approval recorded), so say so.
  const [failure, setFailure] = useState<string | null>(null);
  const here = setUpHere();
  // Each device line's address as typed, starting from the one the person had allowed before, else the page's suggestion.
  const [addresses, setAddresses] = useState<Record<string, string>>(() =>
    Object.fromEntries(asking.filter((c) => c.kind === 'device').map((c) => [c.id, startAddresses?.[c.id] ?? (c as { address: string }).address])));

  // Name the address that will actually be allowed; a refused one becomes '' so the sentence
  // never reads it back.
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
  // A saved key is per service AND address.
  const suggested = (id: string) => {
    const a = asking.find((x) => x.id === id);
    return a?.kind === 'device' ? a.address : undefined;
  };
  const savedHere = (c: KeyedLine) => !!c.savedKey && (c.kind !== 'device' || c.address === suggested(c.id));
  // A key that was just turned away is not the answer: ask for a new one unless the person says otherwise.
  const askNew = (c: KeyedLine) => differentKey[c.id] ?? (here && !!c.keyRefused);
  const toType = keyLines.filter((c) => !savedHere(c) || askNew(c));
  const missingKey = toType.some((c) => !(keys[c.id] ?? '').trim());
  const waitingPrograms = asking.filter((c) => c.kind === 'program');
  const needsTick = !!page.foreign && waitingPrograms.length > 0;
  // What this screen cannot finish, said where Allow would be. A folder already chosen is approved, so it is not asked here.
  const elsewhere = here ? null
    // Someone else's page is never drawn in the Android app (no wall), so a yes here would lead nowhere.
    : isAndroid() && foreignPageNeedsWall(page.foreign) ? OPENS_ON_COMPUTER_MESSAGE
    : waitingPrograms.length > 0 ? 'A program can only be allowed on your computer. Open this page there.'
    : toType.length > 0 ? "Adding a key isn't supported on the phone yet. Open this page on your computer to set it up."
    : folderLines.length > 0 ? "Choosing a folder isn't supported on the phone yet. Open this page on your computer to set it up."
    : null;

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
      const r = await b.approve(page.id, sent, sentAddresses, sentFolders, needsTick && understood ? waitingPrograms.map((c) => c.id) : undefined);
      // Stay "Allowing…" until the host swaps in the page, or it invites a second press.
      if (r.ok) { publishPages(r.pages); return; }
      setFailure(r.message);
    } catch {
      // The reason is unknown, so none is claimed.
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
        <SectionLabel>{eyebrow}</SectionLabel>
        <h3 className="text-base font-semibold text-fg leading-snug">{title}</h3>
      </div>
    </div>
  );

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
      {/* Must stay true: encrypted with the OS keychain, never synced, and the key does leave the
          machine to its own service, so never "not accessible to anyone". */}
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
    {heading(isChange || changedPrograms.length > 0 ? 'This page changed' : 'Before this page opens', isChange && !onlyChanged ? `${page.name} wants additional permissions` : asking.some((c) => c.kind !== 'files' && c.kind !== 'session' && c.kind !== 'chats' && c.kind !== 'inbox' && c.kind !== 'program') ? `${page.name} wants to connect` : `${page.name} wants access`)}

    <div className="flex flex-col gap-2">
      {changedPrograms.map((file) => <div key={file} className="text-sm text-fg" data-program-changed>{file} changed since you allowed it.</div>)}
      <div className="text-xs text-fg-dim">This page would be able to:</div>
      {/* On a re-ask: new permissions, then already allowed. A plain div, not SectionLabel, so "New"
          can be text-fg. */}
      {isChange && <div className="text-xs font-medium text-fg" data-new-label>{onlyChanged ? 'Changed' : 'New'}</div>}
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
            {c.kind === 'program' && c.cannotRun && <Callout tone="warning" compact>{c.cannotRun}</Callout>}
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
                  <span>{!askNew(k) ? `Uses your saved ${k.service} key.` : k.keyRefused ? `${k.service} refused your saved key. You'll paste a new one next.` : `You'll paste a different ${k.service} key next.`}</span>
                  {here && (
                    <Button variant="secondary" size="sm" className="shrink-0 whitespace-nowrap" onClick={() => setDifferentKey((m) => ({ ...m, [c.id]: !askNew(k) }))}>
                      {askNew(k) ? 'Use the saved key' : 'Use a different key'}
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

    {/* The tick sits INSIDE the yellow box (owner: "put the tickbox inside the yellow warning card"). */}
    {needsTick && (
      <Callout tone="warning" title="Not reviewed">
        <div className="flex flex-col gap-3">
          <div>Nobody has reviewed this program. It can do anything you can do on this computer.</div>
          {/* No tick where Allow cannot be pressed: ticking it would do nothing. */}
          {!elsewhere && <ConsentRow checked={understood} onChange={setUnderstood}>I understand, and I trust where this page came from.</ConsentRow>}
        </div>
      </Callout>
    )}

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
      ) : elsewhere ? (
        // The reason sits INSIDE the greyed button (review round 2, D-6), so
        // the one control where Allow would be carries its own explanation.
        <Button variant="primary" disabled className="w-full h-auto" data-finish-on-computer>
          <span className="flex flex-col items-center gap-0.5 py-1 whitespace-normal text-center">
            <span>Finish on your computer</span>
            <span className="text-2xs opacity-80">{elsewhere}</span>
          </span>
        </Button>
      ) : toType.length > 0 ? (
        <Button variant="primary" onClick={() => setStep('keys')} disabled={!addressesOk || !foldersOk || (needsTick && !understood)} className="w-full">Continue</Button>
      ) : (
        // Guide "Buttons": a disabled control says why — here, in a hover hint, like an
        // action waiting on a tick box.
        <Tooltip text={!foldersOk ? 'Choose the folder first' : ''} placement="top">
          <Button variant="primary" onClick={() => { void allow(); }} disabled={busy || !addressesOk || !foldersOk || (needsTick && !understood)} className="w-full">
            {busy ? 'Allowing…' : 'Allow and open'}
          </Button>
        </Tooltip>
      )}
      <Button variant="secondary" onClick={onNotNow} className="w-full">Not now</Button>
    </div>
  </>);
}
