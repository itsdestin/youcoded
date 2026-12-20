import { useState } from 'react';
import { Button, ErrorState } from '../ui';
import { ProviderIcon } from '../ProviderIcon';
import { deviceNoun, getCapabilities } from '../../platform';
import type { AgyAccountStatus } from '../../../shared/agy-account-types';

/**
 * The sign-in step, explained (first-run deck L-3, Destin 2026-10-04: "walk the users
 * quickly through the differences between a plan, an api key, and local models in terms
 * of cost/privacy … assume many app users have never messed with api or local llms"),
 * polished per deck first-run-1 R-3: "add brand icons for claude/gpt/openrouter … make
 * this feel much more polished/premium".
 *
 * Layout B, "pick a kind first" (deck first-run-2 P2-3): three rows, then one kind's facts
 * and buttons on a second page. The all-open cards (A) and the table (C) were not picked.
 */

export type WayIn = 'claude' | 'chatgpt' | 'antigravity' | 'openrouter' | 'local' | 'apikey';

type FactKind = 'cost' | 'privacy' | 'good';
interface Group {
  id: 'plan' | 'payg' | 'local';
  title: string;
  badge: string;
  summary: string;
  facts: { kind: FactKind; text: string }[];
  /** `note`: a line under the buttons about this one. */
  ways: { id: WayIn; label: string; note?: string }[];
  /** A plain sentence under the buttons, for something this device cannot offer. */
  note?: string;
  /** Shown but not pressable: the row's line under the title says why. */
  unavailable?: boolean;
}

/** Antigravity's button, in the three states its settings card has. Not known yet counts as "not signed in": pressing it finds out. */
function antigravityWay(state: AgyAccountStatus['state'], installHere: boolean): Group['ways'][number] {
  if (state === 'signed-in') return { id: 'antigravity', label: 'Use Antigravity', note: 'Signed in with your Google account' };
  // WHY the same "Log in with" words when it is missing (Destin, walkthrough 2026-12-19: "claude does the same thing and we install after a
  // user clicks 'log in with'"): the press installs it first, then signs in, as "Log in with Claude" does for a missing Claude Code.
  // Only where Google has no installer YouCoded can run (installHere false) does the button send the person to Google's page.
  if (state === 'not-installed') return installHere ? { id: 'antigravity', label: 'Log in with Google Antigravity' } : { id: 'antigravity', label: 'Install Antigravity', note: "Antigravity isn't installed, or can't be run. Install it from Google, then log in here." };
  // WHY "Google Antigravity" here too (Destin, 2026-12-19): the button keeps one name whether or not Antigravity is installed yet.
  return { id: 'antigravity', label: 'Log in with Google Antigravity' };
}

/** "A", "A or B", "A, B or C". */
function orList(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

// WHY these words: every fact is something the user can check for themselves, and none
// claims what a company does with their messages beyond "it goes to them" — the
// error-message rule's "never invent a cause" applied to promises.
// WHY `claude` (2026-11-25, iPhone app, card #89): a Claude plan is used through Claude Code, a program, and an iPhone
// cannot start programs. Since 2026-12-10 an iPhone on iOS 27 runs Claude Code in "the box" (capabilities.claudeCode);
// on an older iPhone, offering "Log in with Claude" would end in an install that can never succeed, so the button is
// left out there and one sentence says where a Claude plan does work.
function groups(chatGpt: boolean, claude: boolean, antigravity: AgyAccountStatus['state'] | null, installHere: boolean): Group[] {
  // WHY built from a list (merge: master's no-Claude iPhone wording + this branch's Antigravity wording): each
  // combination gives exactly the sentence either side wrote for it ("Claude or ChatGPT", "Claude, ChatGPT or
  // Google", "ChatGPT"; "as in its own app" when only one company is left).
  const plans = [...(claude ? ['Claude'] : []), 'ChatGPT', ...(antigravity ? ['Google'] : [])];
  const companies = [...(claude ? ['Anthropic'] : []), 'OpenAI', ...(antigravity ? ['Google'] : [])];
  return [
    {
      id: 'plan',
      title: 'A plan you already pay for',
      badge: 'No extra cost',
      summary: `Use your ${orList(plans)} subscription.`,
      facts: [
        { kind: 'cost', text: 'Included in your plan. Its usage limits apply.' },
        { kind: 'privacy', text: companies.length === 1 ? `Messages go to ${companies[0]}, as in its own app.` : `Messages go to ${orList(companies)}, as in their own apps.` },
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

/* Small line icons for the facts and the two ways in that have no company logo. */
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
  // Company marks in their own colours where the mark is coloured (Claude's terracotta);
  // the single-colour marks (OpenAI, OpenRouter) in the page's ink.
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

// WHY the Button primitive with brand classes: every control goes through its primitive;
// `brand-way` (brand.css) gives the white, logo-led sign-in button its look.
function Ways({ ways, onPick, offline, lastWay }: { ways: Group['ways']; onPick: (w: WayIn) => void; offline?: boolean; lastWay?: WayIn | null }) {
  // Card #236 (review R-16): with no internet the login buttons are no use, so the notice
  // takes their place — the guide's "a failed action replaces the buttons it came from".
  // Try again repeats the sign-in that was pressed.
  if (offline) {
    const again = ways.find((w) => w.id === lastWay)?.id ?? ways[0].id;
    return <ErrorState message="No internet connection. Connect, then try again." onRetry={() => onPick(again)} />;
  }
  return (
    <div className="flex flex-col gap-2 max-sm:gap-1.5">
      {ways.map((w) => (
        <Button key={w.id} variant="secondary" size="lg" className="brand-way w-full" onClick={() => onPick(w.id)}>
          <WayIcon id={w.id} />
          <span className="flex-1 text-left">{w.label}</span>
        </Button>
      ))}
      {ways.map((w) => w.note && <p key={w.id} className="text-sm text-fg-dim">{w.note}</p>)}
    </div>
  );
}

function Head({ g, big = false }: { g: Group; big?: boolean }) {
  return (
    <div className="flex items-start gap-3">
      <div className="flex-1 min-w-0">
        <h3 className={`brand-heading text-fg ${big ? 'text-xl max-sm:text-lg' : 'text-lg'}`}>{g.title}</h3>
        <p className="text-sm text-fg-dim">{g.summary}</p>
      </div>
      <span className="brand-badge shrink-0">{g.badge}</span>
    </div>
  );
}

/** Pick a kind first, then its facts and buttons on a second page. */
function Guided({ list, onPick, initial, offline, lastWay }: { list: Group[]; onPick: (w: WayIn) => void; initial: Group['id'] | null; offline?: boolean; lastWay?: WayIn | null }) {
  const [open, setOpen] = useState<Group['id'] | null>(initial);
  // WHY a wider column with three marks, and on every row: in the two-mark width the third disc covered half of the first two logos, and
  // widening one row alone would push its words out of line with the others.
  // WHY w-14 and not w-12 for two marks: two 30px discs, 4px overlapped, are 56px; in 48px both were squeezed into ovals.
  const column = list.some((x) => x.ways.length > 2) ? 'w-16' : 'w-14';
  const marks = (x: Group) => `flex ${column} ${x.ways.length > 2 ? '-space-x-2.5' : '-space-x-1'} shrink-0 justify-center text-fg`;
  const g = list.find((x) => x.id === open);
  if (g) {
    return (
      <section className="brand-card w-full p-6 max-sm:p-4 flex flex-col gap-5 max-sm:gap-3">
        <button type="button" onClick={() => setOpen(null)} className="self-start text-sm text-fg-dim hover:text-fg transition-colors">‹ All options</button>
        <Head g={g} big />
        <Facts facts={g.facts} />
        <Ways ways={g.ways} onPick={onPick} offline={offline} lastWay={lastWay} />
        {g.note && <p className="text-sm text-fg-dim leading-snug">{g.note}</p>}
      </section>
    );
  }
  return (
    <div className="w-full flex flex-col gap-3 max-sm:gap-2">
      {list.map((x) => x.unavailable ? (
        // WHY a row that cannot be pressed (Destin, 2026-11-25): on a phone every other choice costs money, and
        // dropping the free row hid that a free way exists at all; a greyed "Coming soon" row says it is on its way.
        // Its badge stays visible on a narrow screen: it is the row's whole point.
        <div key={x.id} aria-disabled="true" className="brand-card w-full p-5 max-sm:p-3.5 text-left flex items-center gap-4 max-sm:gap-3 select-none">
          {/* WHY dim colours, not a whole-row opacity (review): opacity on top of the dim summary text fell under readable contrast. */}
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
          {/* Narrow window: the badge waits for the second page, so the row's words get the room. */}
          <span className="brand-badge shrink-0 max-sm:hidden">{x.badge}</span>
          <span aria-hidden className="text-fg-muted text-lg">›</span>
        </button>
      ))}
    </div>
  );
}

export function SignInChoices({ chatGpt, antigravity, antigravityInstallHere = false, onPick, offline, lastWay }: { chatGpt: boolean; /** null = not offered here. */ antigravity: AgyAccountStatus['state'] | null; /** YouCoded installs it itself here (AgyAccountStatus.installHere). */ antigravityInstallHere?: boolean; onPick: (w: WayIn) => void; offline?: boolean; lastWay?: WayIn | null }) {
  // WHY the local-model row cannot be opened on a phone: the phone cannot run a model yet (the old page spun on
  // "Checking this computer…" forever, 2026-11-01 test, #11), so it shows as "Coming soon" instead (2026-11-25).
  // A phone paired to a computer is not 'phone' here, so that case is unchanged.
  // `?signInPick=<kind>` is the workbench's photo switch for the second page; the real
  // app's address never carries it, so it always opens on the three rows.
  const pick = new URLSearchParams(location.search).get('signInPick') as Group['id'] | null;
  const phone = deviceNoun() === 'phone';
  // Merged 2026-12-07 (main line + iPhone branch): the main line shows local models on a phone as a "Coming soon"
  // row that cannot be pressed; the iPhone branch drops a group left with no way in at all (the plan row on an
  // iPhone with ChatGPT sign-in switched off). Both hold: the "Coming soon" row stays, an empty pressable row goes.
  const list = groups(chatGpt, getCapabilities().claudeCode, antigravity, antigravityInstallHere)
    .map((g): Group => (g.id === 'local' && phone
      ? { ...g, title: 'Free on this phone', badge: 'Coming soon', summary: 'Local models not yet available on mobile', unavailable: true }
      : g))
    .filter((g) => g.unavailable || g.ways.length > 0);
  return <Guided list={list} onPick={onPick} initial={pick} offline={offline} lastWay={lastWay} />;
}
