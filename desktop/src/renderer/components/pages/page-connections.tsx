// Page connections: the words, the approval screen and the per-page list. ONE function writes
// the sentence, so every surface describes access the same way. Wording rules are load-bearing:
// plain sentences, no levels or badges; "Cannot change anything there" plus what it does NOT
// stop, never "read-only"/"safe" for an outside service; the whole internet gets its own blunt
// line; Remove "stops future use", never "revokes".
import React, { useState } from 'react';
import type { PageConnection, PageConnectionStatus, PageSummary, PagesBridge } from '../../../shared/pages-types';
import { PLAID_SERVICE, plaidAddress } from '../../../shared/pages-types';
import { isRemoteMode, deviceNoun } from '../../platform';
import { isWorkbenchMode } from '../../workbench-mode';
import { Button, CARD_LEVEL_1, ErrorState, FieldError, SectionLabel, TextInput } from '../ui';
import { Dialog } from '../ui/Dialog';
import { PageGlyph } from './page-icons';
import { cleanDeviceAddress, deviceAddressProblem } from '../../../shared/page-device-address';
import { publishPages } from './use-pages';

function bridge(): PagesBridge | undefined {
  return (window as unknown as { claude?: { pages?: PagesBridge } }).claude?.pages;
}

/** A new key is typed on the computer only. `?pagesPhone=1` shows the remote state. */
function keysEnteredHere(): boolean {
  if (isWorkbenchMode() && new URLSearchParams(location.search).get('pagesPhone') === '1') return false;
  return !isRemoteMode();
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
      return c.access === 'lookup'
        ? { what: `Look things up on ${c.address} using your ${c.service} key.`, limit: LOOKUP_LIMIT }
        : { what: `Look up and change things on ${c.address} using your ${c.service} key.`, limit: 'It can do whatever that key allows.' };
    case 'public':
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
    case 'program':
      return { what: `Run ${c.file} on this computer.`, limit: 'It can do anything your account on this computer can.' };
  }
}

function listWords(items: string[]): string {
  return items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The widest permission a page can ask for gets its meaning spelled out. */
const PROGRAM_MEANS = [
  'It can read and change your files, use your sign-ins, and reach the internet.',
  'Allowed for this exact version of the file. If the file changes, the page asks again.',
  'Closing the page stops it running, but cannot undo what it already did.',
];

/**
 * A page that sees chats and also reaches elsewhere could carry the list there; shown once,
 * only then. A function because the noun depends on the device at call time.
 */
const chatsCombined = () => `With its other permissions, this page could send your chat list outside this ${deviceNoun()}.`;
function reachesOutside(c: PageConnection): boolean {
  return c.kind !== 'chats' && c.kind !== 'session';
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

function ConnectionLine({ c, children, small }: { c: PageConnectionStatus; children?: React.ReactNode; small?: boolean }) {
  const words = describeConnection(c);
  return (
    <div className="flex flex-col gap-1.5" data-page-connection={c.kind}>
      <div className={`${small ? 'text-xs' : 'text-sm'} text-fg-2 leading-relaxed`}>
        {withAddress(words.what, addressOf(c), c.kind === 'device')} <span className="text-fg-dim">{words.limit}</span>
      </div>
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

const PLAID_KEYS_PAGE = 'https://dashboard.plaid.com/developers/keys';
const PLAID_KEY_STEPS = (env: string) => [
  'Sign in at dashboard.plaid.com (making an account is free).',
  'Open Developers, then Keys.',
  `Copy your client ID and your ${env === 'sandbox' ? 'Sandbox' : 'Production'} secret into the two boxes below.`,
];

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
      <div className="text-xs text-fg-dim">Where to find it, from this page's author:</div>
      <ol className="list-decimal pl-5 text-sm text-fg-2 leading-relaxed flex flex-col gap-0.5">
        {steps.map((t, i) => <li key={i}>{t}</li>)}
      </ol>
      {openOnDevice}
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
export function PageApproval({ page, onNotNow }: { page: PageSummary; onNotNow: () => void }) {
  const all = page.connections ?? [];
  const asking = all.filter((c) => !c.approved);
  const already = all.filter((c) => c.approved);
  // A re-ask also shows what was already allowed.
  const isChange = already.length > 0;
  // `?pagesStep=keys` opens the key step directly (a `shoot` screen).
  const [step, setStep] = useState<'what' | 'keys'>(() =>
    isWorkbenchMode() && new URLSearchParams(location.search).get('pagesStep') === 'keys' ? 'keys' : 'what');
  const [keys, setKeys] = useState<Record<string, string>>({});
  // Plaid's two values are joined into one saved key.
  const [plaidParts, setPlaidParts] = useState<Record<string, { clientId: string; secret: string }>>({});
  const setPlaidPart = (id: string, part: 'clientId' | 'secret', v: string) => setPlaidParts((m) => {
    const next = { ...(m[id] ?? { clientId: '', secret: '' }), [part]: v };
    setKeys((k) => ({ ...k, [id]: next.clientId.trim() && next.secret.trim() ? JSON.stringify({ clientId: next.clientId.trim(), secret: next.secret.trim() }) : '' }));
    return { ...m, [id]: next };
  });
  const [differentKey, setDifferentKey] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  // Allowing can fail with no keychain (no approval recorded), so say so.
  const [failure, setFailure] = useState<string | null>(null);
  const here = keysEnteredHere();
  // Each device line's address as typed, starting from the page's suggestion.
  const [addresses, setAddresses] = useState<Record<string, string>>(() =>
    Object.fromEntries(asking.filter((c) => c.kind === 'device').map((c) => [c.id, (c as { address: string }).address])));

  // Name the address that will actually be allowed; a refused one becomes '' so the sentence
  // never reads it back.
  const asTyped = (c: PageConnectionStatus): PageConnectionStatus =>
    c.kind === 'device' && addresses[c.id] !== undefined ? { ...c, address: cleanDeviceAddress(addresses[c.id]) ?? '' } : c;
  const shown = asking.map(asTyped);
  const addressesOk = shown.every((c) => c.kind !== 'device' || cleanDeviceAddress(addresses[c.id]) !== null);

  const keyLines: KeyedLine[] = shown.flatMap((c): KeyedLine[] =>
    c.kind === 'key' || (c.kind === 'device' && c.needsKey) ? [c as KeyedLine] : c.kind === 'plaid' ? [plaidKeyed(c)] : []);
  // A saved key is per service AND address.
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
    try {
      const r = await b.approve(page.id, sent, sentAddresses);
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
    return shell(<>
      {heading('One more step', names.length === 1 ? `Add your ${names[0]} key` : 'Add your keys')}
      {toType.map((c) => (
        <div key={c.id} className="flex flex-col gap-3" data-page-key-step={c.service}>
          {toType.length > 1 && <div className="text-sm font-medium text-fg">{c.service}</div>}
          <KeyHelp c={c} />
          {c.kind === 'plaid' ? (<>
            <TextInput
              autoComplete="off"
              spellCheck={false}
              aria-label="Your Plaid client ID"
              placeholder="Client ID"
              value={plaidParts[c.id]?.clientId ?? ''}
              onChange={(e) => setPlaidPart(c.id, 'clientId', e.target.value)}
              className="select-text"
            />
            <TextInput
              type="password"
              autoComplete="off"
              aria-label={`Your Plaid ${c.environment === 'sandbox' ? 'Sandbox' : 'Production'} secret`}
              placeholder={`${c.environment === 'sandbox' ? 'Sandbox' : 'Production'} secret`}
              value={plaidParts[c.id]?.secret ?? ''}
              onChange={(e) => setPlaidPart(c.id, 'secret', e.target.value)}
              className="select-text"
            />
          </>) : (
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
        Your key is stored encrypted on this computer only. It isn't backed up or synced, and YouCoded sends it only to {toType.length === 1 ? <Address address={toType[0].address} device={toType[0].kind === 'device'} /> : 'the service it belongs to'}.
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
    {heading(isChange ? 'This page changed' : 'Before this page opens', isChange ? `${page.name} wants additional permissions` : `${page.name} wants to connect`)}

    <div className="flex flex-col gap-2">
      <div className="text-xs text-fg-dim">This page would be able to:</div>
      {/* On a re-ask: new permissions, then already allowed. A plain div, not SectionLabel, so "New"
          can be text-fg. */}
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
            {c.kind === 'chats' && all.some(reachesOutside) && (
              <div className="text-xs text-fg-muted leading-relaxed" data-chats-combined>{chatsCombined()}</div>
            )}
            {c.kind === 'device' && (
              <DeviceAddressField c={c} value={addresses[c.id] ?? ''} onChange={(v) => setAddresses((m) => ({ ...m, [c.id]: v }))} />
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
    </div>

    {failureState}

    <div className="flex flex-col gap-2">
      {/* A phone cannot type a key. */}
      {toType.length > 0 && !here ? (
        <Button variant="primary" disabled className="w-full h-auto" data-finish-on-computer>
          <span className="flex flex-col items-center gap-0.5 py-1 whitespace-normal text-center">
            <span>Finish on your computer</span>
            <span className="text-2xs opacity-80">Adding a key isn't supported on the phone yet. Open this page on your computer to set it up.</span>
          </span>
        </Button>
      ) : toType.length > 0 ? (
        <Button variant="primary" onClick={() => setStep('keys')} disabled={!addressesOk} className="w-full">Continue</Button>
      ) : (
        <Button variant="primary" onClick={() => { void allow(); }} disabled={busy || !addressesOk} className="w-full">
          {busy ? 'Allowing…' : 'Allow and open'}
        </Button>
      )}
      <Button variant="secondary" onClick={onNotNow} className="w-full">Not now</Button>
    </div>
  </>);
}

export function PageConnectionsDialog({ page, onClose, onConnect }: { page: PageSummary | null; onClose: () => void; onConnect: (pageId: string) => void }) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const remove = async (connectionId: string) => {
    const b = bridge();
    if (!page || !b?.removeConnection) return;
    publishPages(await b.removeConnection(page.id, connectionId));
    setConfirming(null);
  };
  const list = page?.connections ?? [];
  return (
    <Dialog screen="pages/library/connections" open={page !== null} onClose={onClose} layer={3} size="panel" title={page ? `${page.name} · connections` : ''}
      subtitle={list.length > 0 ? 'Saved keys are kept under Settings › Account › Connected services.' : undefined}>
      <div className="flex flex-col gap-3">
        {list.length === 0 && <div className="text-sm text-fg-muted">This page reaches nothing outside itself.</div>}
        {list.map((c) => (
          <div key={c.id} className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`}>
            <ConnectionLine c={c} small />
            {confirming === c.id ? (
              <div className="flex flex-col gap-2">
                <div className="text-2xs text-fg-2 leading-relaxed" data-remove-confirm>
                  This stops future use. It cannot undo anything the page already sent or received. The page will ask again next time it opens.
                </div>
                <div className="flex items-center justify-end gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setConfirming(null)}>Never mind</Button>
                  <Button variant="danger" size="sm" onClick={() => { void remove(c.id); }}>Remove</Button>
                </div>
              </div>
            ) : (
              // Connecting goes through the page's approval card, the one place to agree.
              <div className="flex justify-end">
                {c.approved
                  ? <Button variant="secondary" size="sm" onClick={() => setConfirming(c.id)}>Remove</Button>
                  : <Button variant="primary" size="sm" data-connect onClick={() => { if (page) onConnect(page.id); }}>Connect</Button>}
              </div>
            )}
          </div>
        ))}
      </div>
    </Dialog>
  );
}
