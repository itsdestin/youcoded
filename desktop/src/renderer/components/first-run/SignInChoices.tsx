import { useState } from 'react';
import { Button, ErrorState } from '../ui';
import { ProviderIcon } from '../ProviderIcon';
import { deviceNoun, getCapabilities } from '../../platform';
import { earlySetup, setEarlySetup } from './early-setup';
import { MonitorIcon, PhoneIcon } from '../mesh/MonitorIcon';
import type { AgyAccountStatus } from '../../../shared/agy-account-types';

/**
 * The first-run sign-in step: three kinds (plan, API key, local model) as rows, then one
 * kind's facts and buttons on a second page. Written for people who never used an API.
 */

export type WayIn = 'claude' | 'chatgpt' | 'antigravity' | 'openrouter' | 'local' | 'apikey';

type FactKind = 'cost' | 'privacy' | 'good';
interface Group {
  id: 'plan' | 'payg' | 'local';
  title: string;
  badge: string;
  summary: string;
  facts: { kind: FactKind; text: string }[];
  /** A line under the buttons about this one. */
  ways: { id: WayIn; label: string; note?: string }[];
  /** For something this device cannot offer. */
  note?: string;
  /** Shown but not pressable; the row says why. */
  unavailable?: boolean;
}

/** Unknown counts as "not signed in": pressing finds out. */
function antigravityWay(state: AgyAccountStatus['state'], installHere: boolean): Group['ways'][number] {
  if (state === 'signed-in') return { id: 'antigravity', label: 'Use Antigravity', note: 'Signed in with your Google account. Uses your Gemini plan.' };
  // Same "Log in with" words when not installed: the press installs first. A link to Google
  // only where YouCoded has no installer.
  if (state === 'not-installed') return installHere ? { id: 'antigravity', label: 'Log in with Google Antigravity', note: 'Uses your Gemini plan.' } : { id: 'antigravity', label: 'Install Antigravity', note: "Antigravity isn't installed, or can't be run. Install it from Google, then log in here. Uses your Gemini plan." };
  return { id: 'antigravity', label: 'Log in with Google Antigravity', note: 'Uses your Gemini plan.' };
}

// Every fact must be checkable by the user; promise nothing about what a company does with
// messages. An iPhone too old to run Claude Code gets no Claude button, just a sentence.
function groups(chatGpt: boolean, claude: boolean, agyOffered: AgyAccountStatus['state'] | null, installHere: boolean): Group[] {
  // Antigravity only alongside Claude, so no "ChatGPT or Google" wording is ever composed.
  const antigravity = claude ? agyOffered : null;
  return [
    {
      id: 'plan',
      title: 'A plan you already pay for',
      badge: 'No extra cost',
      summary: !claude ? 'Use your ChatGPT subscription.' : antigravity ? 'Use your Claude, ChatGPT or Google subscription.' : 'Use your Claude or ChatGPT subscription.',
      facts: [
        { kind: 'cost', text: 'Included in your plan. Its usage limits apply.' },
        { kind: 'privacy', text: !claude ? 'Messages go to OpenAI, as in its own app.' : antigravity ? 'Messages go to Anthropic, OpenAI or Google, as in their own apps.' : 'Messages go to Anthropic or OpenAI, as in their own apps.' },
        { kind: 'good', text: 'The strongest models.' },
      ],
      ways: [...(claude ? [{ id: 'claude' as const, label: 'Log in with Claude' }] : []), ...(chatGpt ? [{ id: 'chatgpt' as const, label: 'Log in with ChatGPT' }] : []), ...(antigravity ? [antigravityWay(antigravity, installHere)] : [])],
      ...(claude ? {} : { note: 'A Claude plan works through Claude Code, which runs on a computer. To use yours here, connect this iPhone to YouCoded on your computer after setup.' }),
    },
    {
      id: 'payg',
      title: 'Pay as you go',
      badge: 'Pay per message',
      summary: 'Add credit, then pay only for what you use.',
      facts: [
        { kind: 'cost', text: 'Charged per message from credit you add first.' },
        { kind: 'privacy', text: 'Messages go to the company running the model you pick.' },
        { kind: 'good', text: 'Trying many models without a subscription.' },
      ],
      ways: [{ id: 'openrouter', label: 'Log in with OpenRouter' }, { id: 'apikey', label: 'Use an API key' }],
    },
    {
      id: 'local',
      title: 'Free, on this computer',
      badge: 'Private',
      summary: 'Download a model and run it yourself.',
      facts: [
        { kind: 'cost', text: 'Free. Needs a few GB of space.' },
        { kind: 'privacy', text: 'Nothing leaves this computer.' },
        { kind: 'good', text: 'Working offline. Slower and simpler than the big models.' },
      ],
      ways: [{ id: 'local', label: 'Use a local model' }],
    },
  ];
}

const stroke = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
function FactIcon({ kind }: { kind: FactKind }) {
  return (
    <svg viewBox="0 0 24 24" width={14} height={14} aria-hidden {...stroke} className="shrink-0 mt-0.5 text-accent">
      {kind === 'cost' && <><circle cx="12" cy="12" r="9" /><path d="M14.8 9.2a3 2.4 0 0 0-2.8-1.4c-1.7 0-3 .9-3 2.1 0 2.8 6 1.4 6 4.2 0 1.2-1.3 2.1-3 2.1a3 2.4 0 0 1-2.8-1.4M12 6.2v1.6m0 8.4v1.6" /></>}
      {kind === 'privacy' && <><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>}
      {kind === 'good' && <path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.8l-5.2 2.8 1-5.8L3.5 9.7l5.9-.9z" />}
    </svg>
  );
}
function WayIcon({ id }: { id: WayIn }) {
  // Claude's mark in its terracotta; single-colour marks in ink.
  if (id === 'claude') return <span style={{ color: '#D97757' }}><ProviderIcon icon="claude" size={18} /></span>;
  if (id === 'chatgpt') return <ProviderIcon icon="openai" size={18} />;
  if (id === 'antigravity') return <span style={{ color: 'var(--brand-antigravity)' }}><ProviderIcon icon="antigravity" size={18} /></span>;
  if (id === 'openrouter') return <ProviderIcon icon="openrouter" size={18} />;
  if (id === 'apikey') {
    return (
      <svg viewBox="0 0 24 24" width={18} height={18} aria-hidden {...stroke}>
        <circle cx="8" cy="15" r="4" /><path d="M11 12l8-8m-3 3l2 2m-4 0l1.5 1.5" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width={18} height={18} aria-hidden {...stroke}>
      <rect x="4" y="5" width="16" height="11" rx="1.5" /><path d="M2.5 19h19" />
    </svg>
  );
}

function Facts({ facts }: { facts: Group['facts'] }) {
  return (
    <ul className="flex flex-col gap-1.5 max-sm:gap-1 text-sm max-sm:text-sm-tight text-fg-2">
      {facts.map((f) => (
        <li key={f.kind} className="flex gap-2.5 leading-snug"><FactIcon kind={f.kind} />{f.text}</li>
      ))}
    </ul>
  );
}

// `brand-way` (brand.css) is the white sign-in button.
function Ways({ ways, onPick, offline, lastWay }: { ways: Group['ways']; onPick: (w: WayIn) => void; offline?: boolean; lastWay?: WayIn | null }) {
  // Offline, the notice replaces the login buttons only: a local model app and a key both work from here.
  const logins = offline ? ways.filter((w) => w.id !== 'local' && w.id !== 'apikey') : [];
  const shown = ways.filter((w) => !logins.includes(w));
  // Try again repeats the pressed sign-in.
  const again = logins.find((w) => w.id === lastWay)?.id ?? logins[0]?.id;
  return (
    <div className="flex flex-col gap-2 max-sm:gap-1.5">
      {again && <ErrorState message="No internet connection. Connect, then try again." onRetry={() => onPick(again)} />}
      {shown.map((w) => (
        <Button key={w.id} variant="secondary" size="lg" className="brand-way w-full" onClick={() => onPick(w.id)}>
          <WayIcon id={w.id} />
          <span className="flex-1 text-left">{w.label}</span>
        </Button>
      ))}
      {shown.map((w) => w.note && <p key={w.id} className="text-sm text-fg-dim">{w.note}</p>)}
    </div>
  );
}

function Head({ g, big = false }: { g: Group; big?: boolean }) {
  return (
    <div className="flex items-start gap-3">
      <div className="flex-1 min-w-0">
        <h3 className={`brand-heading text-fg ${big ? 'text-xl max-sm:text-base' : 'text-lg'}`}>{g.title}</h3>
        <p className="text-sm max-sm:text-sm-tight text-fg-dim">{g.summary}</p>
      </div>
      <span className="brand-badge shrink-0">{g.badge}</span>
    </div>
  );
}

// DRAWINGS, not the feature: `?pair=a|b|c` adds one way to the other devices to this screen; the press does nothing.
const pairDrawing = () => new URLSearchParams(location.search).get('pair');

function PairRow() {
  return (
    <button type="button" className="brand-card brand-card--press w-full p-5 max-sm:p-3.5 text-left flex items-center gap-4 max-sm:gap-3">
      <span className="flex w-14 -space-x-1 shrink-0 justify-center text-fg">
        <span className="brand-way-chip"><MonitorIcon className="w-4 h-4" /></span>
        <span className="brand-way-chip"><PhoneIcon className="w-4 h-4" /></span>
      </span>
      <span className="flex-1 min-w-0">
        <span className="block brand-heading text-lg max-sm:text-base text-fg">Join your devices</span>
        <span className="block text-sm max-sm:text-sm-tight text-fg-dim">If you already use YouCoded.</span>
      </span>
      <span aria-hidden className="text-fg-muted text-lg">›</span>
    </button>
  );
}

function PairButton() {
  return (
    <Button variant="secondary" size="lg" className="brand-way w-full">
      <MonitorIcon className="w-[18px] h-[18px]" />
      <span className="flex-1 text-left">Join your devices</span>
    </Button>
  );
}

function PairTop() {
  return (
    <section className="brand-card w-full p-5 max-sm:p-3.5 flex flex-col gap-3 mb-2">
      <h3 className="brand-heading text-lg max-sm:text-base text-fg">Already use YouCoded?</h3>
      <PairButton />
    </section>
  );
}

function Guided({ list, onPick, initial, offline, lastWay, onBack }: { list: Group[]; onPick: (w: WayIn) => void; initial: Group['id'] | null; offline?: boolean; lastWay?: WayIn | null; onBack?: () => void }) {
  const [open, setOpenHere] = useState<Group['id'] | null>(initial);
  const setOpen = (id: Group['id'] | null) => { setOpenHere(id); if (earlySetup().waiting) setEarlySetup({ open: id }); };
  // Wider column for three marks, on every row so text stays aligned. w-14 for two: w-12
  // squeezes the discs.
  const column = list.some((x) => x.ways.length > 2) ? 'w-16' : 'w-14';
  const marks = (x: Group) => `flex ${column} ${x.ways.length > 2 ? '-space-x-2.5' : '-space-x-1'} shrink-0 justify-center text-fg`;
  const g = list.find((x) => x.id === open);
  if (g) {
    return (
      <section className="brand-card w-full p-6 max-sm:p-4 flex flex-col gap-5 max-sm:gap-3">
        <button type="button" onClick={() => { setOpen(null); onBack?.(); }} className="self-start text-sm text-fg-dim hover:text-fg transition-colors">‹ All options</button>
        <Head g={g} big />
        <Facts facts={g.facts} />
        {/* The local model needs no sign-in, so the offline notice does not stand in for it. */}
        <Ways ways={g.ways} onPick={onPick} offline={offline && g.id !== 'local'} lastWay={lastWay} />
        {g.note && <p className="text-sm text-fg-dim leading-snug">{g.note}</p>}
      </section>
    );
  }
  return (
    <div className="w-full flex flex-col gap-3 max-sm:gap-2">
      {pairDrawing() === 'c' && <PairTop />}
      {list.map((x) => x.unavailable ? (
        // A greyed "Coming soon" row shows a free way is on its way.
        <div key={x.id} aria-disabled="true" className="brand-card w-full p-5 max-sm:p-3.5 text-left flex items-center gap-4 max-sm:gap-3 select-none">
          {/* Dim the colours, not the row: stacked opacity is unreadable. */}
          <span className={`${marks(x)} opacity-50`}>
            {x.ways.map((w) => <span key={w.id} className="brand-way-chip"><WayIcon id={w.id} /></span>)}
          </span>
          <span className="flex-1 min-w-0">
            <span className="block brand-heading text-lg max-sm:text-base text-fg-dim">{x.title}</span>
            <span className="block text-sm max-sm:text-sm-tight text-fg-dim">{x.summary}</span>
          </span>
          <span className="brand-badge shrink-0">{x.badge}</span>
        </div>
      ) : (
        <button key={x.id} type="button" onClick={() => setOpen(x.id)} className="brand-card brand-card--press w-full p-5 max-sm:p-3.5 text-left flex items-center gap-4 max-sm:gap-3">
          <span className={marks(x)}>
            {x.ways.map((w) => <span key={w.id} className="brand-way-chip"><WayIcon id={w.id} /></span>)}
          </span>
          <span className="flex-1 min-w-0">
            <span className="block brand-heading text-lg max-sm:text-base text-fg">{x.title}</span>
            <span className="block text-sm max-sm:text-sm-tight text-fg-dim">{x.summary}</span>
          </span>
          {/* Narrow: the badge waits for page two. */}
          <span className="brand-badge shrink-0 max-sm:hidden">{x.badge}</span>
          <span aria-hidden className="text-fg-muted text-lg">›</span>
        </button>
      ))}
      {pairDrawing() === 'a' && <PairRow />}
      {pairDrawing() === 'b' && <div className="pt-2"><PairButton /></div>}
    </div>
  );
}

export function SignInChoices({ chatGpt, antigravity, antigravityInstallHere = false, onPick, offline, lastWay, onBack }: { chatGpt: boolean; /** null = not offered here. */ antigravity: AgyAccountStatus['state'] | null; /** YouCoded installs it itself here (AgyAccountStatus.installHere). */ antigravityInstallHere?: boolean; onPick: (w: WayIn) => void; offline?: boolean; lastWay?: WayIn | null; /** "All options" was pressed. */ onBack?: () => void }) {
  // A phone cannot run a local model yet, so that row is "Coming soon". `?signInPick=<kind>` is
  // the workbench's photo switch.
  const pick = new URLSearchParams(location.search).get('signInPick') as Group['id'] | null;
  const phone = deviceNoun() === 'phone';
  // A group left with no way in is dropped; the "Coming soon" row stays.
  const list = groups(chatGpt, getCapabilities().claudeCode, antigravity, antigravityInstallHere)
    .map((g): Group => (g.id === 'local' && phone
      ? { ...g, title: 'Free on this phone', badge: 'Coming soon', summary: 'Local models not yet available on mobile', unavailable: true }
      : g))
    .filter((g) => g.unavailable || g.ways.length > 0);
  // This list is unmounted while a browser sign-in opens. Come back to that sign-in's page, or an
  // offline press, Cancel or failure lands on the three choices with the reason out of sight.
  const from = lastWay && lastWay !== 'apikey' && lastWay !== 'local' ? list.find((g) => g.ways.some((w) => w.id === lastWay))?.id : undefined;
  return <Guided list={list} onPick={onPick} initial={pick ?? from ?? earlySetup().open} offline={offline} lastWay={lastWay} onBack={onBack} />;
}
