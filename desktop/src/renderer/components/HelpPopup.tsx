// desktop/src/renderer/components/HelpPopup.tsx
// Settings → Help & feedback (first-run guide design 2026-09-10, §1.6; absorbed
// the Development popup 2026-09-28). The shared <Dialog> shell with <SettingRow> rows,
// so it picks up every theme's tokens and needs no colours of its own.
import { useEffect, useState } from 'react';
import { Dialog, SectionLabel, SettingRow, Toggle } from './ui';
import { AutoInstallRow, BetaChannelRow } from './BetaChannelToggle';
import { useEscClose } from '../hooks/use-esc-close';
import { useGuideReset } from './guide/guide-events';
import { guideOffHere } from './guide/guide-state';
import { openUrl } from '../open-url';
import { getCapabilities } from '../platform';

interface Props {
  open: boolean;
  onClose: () => void;
  /** Replays the buddy's tour. Absent where there is no tour (phone, browser). */
  onShowMeAround?: () => void;
  /** Opens the app's existing bug-report surface (BugReportPopup). */
  onOpenBug: () => void;
  /** Opens the contribution walkthrough (ContributePopup). */
  onOpenContribute: () => void;
}

const COMMUNITY_URL = 'https://www.reddit.com/r/youcoded/';
const KNOWN_ISSUES_URL = 'https://github.com/itsdestin/youcoded/issues';
// WHY: the old target (youcoded-dev's ROADMAP.md) was deleted 2026-10-15 and 404'd.
// youcoded.ai/roadmap is generated from the app repo's ROADMAP.md ("coming soon"
// until the public roadmap, card #174, is built — Destin, 2026-12-09).
const ROADMAP_URL = 'https://youcoded.ai/roadmap';

// The switch that arms the new-user tips (design §4). '1' is on; anything else,
// or no key, is off. The wizard hand-off writes it; this row sets and clears it.
const TIPS_KEY = 'youcoded-tips-armed';

function readTipsArmed(): boolean {
  // WHY try/catch: localStorage throws in a sandboxed WebView, a private
  // window and some remote-browser contexts — the switch must just read "off"
  // there instead of taking the whole Settings drawer down with it.
  try {
    return localStorage.getItem(TIPS_KEY) === '1';
  } catch {
    return false;
  }
}

function writeTipsArmed(on: boolean): void {
  try {
    if (on) localStorage.setItem(TIPS_KEY, '1');
    else localStorage.removeItem(TIPS_KEY);
  } catch {
    // Nothing to do: the switch still flips on screen for this sitting.
  }
}

export function HelpPopup({ open, onClose, onShowMeAround, onOpenBug, onOpenContribute }: Props) {
  useEscClose(open, onClose);
  // The first-run tour moving on closes this popup (guide-events.ts).
  useGuideReset(onClose);
  const [tipsArmed, setTipsArmed] = useState(readTipsArmed);
  // WHY re-read on open: the tour's hand-off and a tip's "Stop showing tips"
  // both write this key while the popup is closed. Initial state alone would
  // show a stale switch the second time the popup opens.
  useEffect(() => {
    if (open) setTipsArmed(readTipsArmed());
  }, [open]);

  if (!open) return null;
  // WHY the default scrolling body (unlike Development's scrollBody={false}):
  // this popup has many rows in three groups, which sits near the
  // `prompt` height cap on a short window. G-11: a dialog must never switch
  // the body off and then overflow — the shared body scrolls and fades instead.
  return (
    // WHY one popup in three labelled groups (trial, 2026-09-28 — Destin,
    // popup-spacing#SP-4: "consolidate/sort the overlap between this and the help
    // and feedback tab"). Development repeated three of these rows (report a bug,
    // known issues, the roadmap); it is folded in here and leaves the Settings list.
    // The version line went: About carries it, and a bare line broke "nothing bare".
    <Dialog screen="settings/help" open onClose={onClose} size="panel" title="Help & feedback">
      {/* data-guide-anchor: the tour's last stop rings this page. */}
      <div className="space-y-4" data-guide-anchor="help-popup">
        {/* The phone has neither the tour nor tips (guide-state.ts guideOffHere): the section would be empty. */}
        {!guideOffHere() && <section>
          <SectionLabel className="mb-2">Getting started</SectionLabel>
          <div className="space-y-2">
            {/* Only where a tour exists (desktop): a row that visibly does nothing
                on the phone is worse than no row. */}
            {onShowMeAround && (
              <SettingRow
                icon={<CompassIcon />}
                title="Show me around"
                description="The buddy's tour, again"
                onClick={() => { onShowMeAround(); onClose(); }}
              />
            )}
            <SettingRow
              icon={<LightbulbIcon />}
              title="Tips for new users"
              description="Hints as things come up"
              control={
                <Toggle
                  checked={tipsArmed}
                  onChange={(next) => { writeTipsArmed(next); setTipsArmed(next); }}
                  aria-label="Tips for new users"
                />
              }
            />
          </div>
        </section>}
        <section>
          <SectionLabel className="mb-2">Questions and feedback</SectionLabel>
          <div className="space-y-2">
            <SettingRow
              icon={<PeopleIcon />}
              title="Community on Reddit"
              description="Questions, ideas, other users"
              // Stays open behind the browser, like Known issues (Destin, review deck Q-1: all three the same).
              onClick={() => { openUrl(COMMUNITY_URL); }}
            />
            <SettingRow
              icon={<BugIcon />}
              title="Report a bug or request a feature"
              description="Send it to the YouCoded team"
              onClick={() => { onOpenBug(); onClose(); }}
            />
            <SettingRow
              icon={<ClipboardListIcon />}
              title="Known issues"
              description="Browse open issues on GitHub"
              // WHY no onClose (card #142, Destin overnight deck C-9, 2026-11-13: "keep Help open behind"): the page opens in the browser,
              // and a Help window that vanished made the click look like it did nothing when the browser opened out of sight.
              onClick={() => { openUrl(KNOWN_ISSUES_URL); }}
            />
            {/* WHY noopener: a public page, opened the way Development opened it. */}
            <SettingRow
              icon={<ClipboardListIcon />}
              title="Roadmap"
              description="See what's planned on GitHub"
              // Stays open behind the browser, like Known issues (Destin, review deck Q-1).
              onClick={() => { openUrl(ROADMAP_URL); }}
            />
          </div>
        </section>
        {/* WHY hidden without programs: Contribute downloads YouCoded's code with git, which an iPhone cannot run, so
            it ended in "The download didn't finish" (2026-12 iPhone sweep). */}
        {getCapabilities().programs && <section>
          <SectionLabel className="mb-2">Help build YouCoded</SectionLabel>
          <div className="space-y-2">
            <SettingRow
              icon={<CodeBracketsIcon />}
              title="Contribute to YouCoded"
              description="Start with a conversation, not code"
              onClick={() => { onOpenContribute(); onClose(); }}
            />
          </div>
        </section>}
        {/* #183: the two update switches get their own group (auto-updates-review#Q-group,
            "own-group"): automatic updates are not about helping build YouCoded, and
            "Updates" is the name the update popup already gives the same two rows. */}
        {/* WHY the group hides itself when empty (2026-12-12 iPhone sweep): each row draws nothing where the host has
            no such setting (the iPhone has neither: Apple updates the app), which left an "Updates" heading over
            nothing. The rows ask the host themselves, so the group follows what they drew. */}
        <section className="has-[>div:empty]:hidden">
          <SectionLabel className="mb-2">Updates</SectionLabel>
          <div className="space-y-2">
            <BetaChannelRow variant="nav" icon={<FlaskIcon />} />
            <AutoInstallRow variant="nav" icon={<RefreshIcon />} />
          </div>
        </section>
      </div>
    </Dialog>
  );
}

// Inline SVG icons in the settings-row style (stroke 1.8, currentColor →
// text-fg-muted). Each viewBox is 24×24, rendered at 16×16, round caps and joins.

function RefreshIcon() {
  // Two curved arrows — an update that comes round by itself.
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 11a8 8 0 0 0-14.5-4.5L4 8" />
      <path d="M4 4v4h4" />
      <path d="M4 13a8 8 0 0 0 14.5 4.5L20 16" />
      <path d="M20 20v-4h-4" />
    </svg>
  );
}

function CompassIcon() {
  // A compass — "show me around" is wayfinding.
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="9" />
      <path d="M15.5 8.5 L13.5 13.5 L8.5 15.5 L10.5 10.5 Z" />
    </svg>
  );
}

function LightbulbIcon() {
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      {/* Bulb */}
      <path d="M9 15.5 a6 6 0 1 1 6 0 v1.5 H9 z" />
      {/* Base */}
      <path d="M10 20 H14" />
    </svg>
  );
}

function PeopleIcon() {
  // Two heads — a community, not a single account.
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <circle cx="9" cy="8" r="3.5" />
      <path d="M2.5 20 a6.5 6.5 0 0 1 13 0" />
      <path d="M16 5 a3.5 3.5 0 0 1 0 7" />
      <path d="M17.5 13.5 a6 6 0 0 1 4 6.5" />
    </svg>
  );
}

function BugIcon() {
  // Same glyph as Development's Report row, so the two entrances to one
  // surface look the same.
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 8 a4 4 0 0 1 8 0 v8 a4 4 0 0 1 -8 0 z" />
      <path d="M9 7 L7 4" />
      <path d="M15 7 L17 4" />
      <path d="M8 11 L5 11" />
      <path d="M8 14 L4 15" />
      <path d="M8 17 L5 19" />
      <path d="M16 11 L19 11" />
      <path d="M16 14 L20 15" />
      <path d="M16 17 L19 19" />
    </svg>
  );
}

function ClipboardListIcon() {
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 5 H7 a2 2 0 0 0 -2 2 v12 a2 2 0 0 0 2 2 h10 a2 2 0 0 0 2 -2 v-12 a2 2 0 0 0 -2 -2 h-2" />
      <rect x="9" y="3" width="6" height="4" rx="1" />
      <path d="M9 12 H15" />
      <path d="M9 15 H15" />
      <path d="M9 18 H13" />
    </svg>
  );
}

function CodeBracketsIcon() {
  // </> — the iconic developer "code" symbol. Ties to "contribute to a codebase".
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 7 L4 12 L9 17" />
      <path d="M15 7 L20 12 L15 17" />
      <path d="M14 5 L10 19" />
    </svg>
  );
}

function FlaskIcon() {
  // Lab flask — "a build that is still being tested". Same stroke weight and
  // 24×24 box as the three above so the icon column stays even.
  return (
    <svg className="w-4 h-4 text-fg-muted" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      {/* Neck */}
      <path d="M10 3 V9 L5 18 a2 2 0 0 0 1.8 3 h10.4 a2 2 0 0 0 1.8 -3 L14 9 V3" />
      {/* Lip */}
      <path d="M9 3 H15" />
      {/* Liquid line */}
      <path d="M7.2 14 H16.8" />
    </svg>
  );
}
