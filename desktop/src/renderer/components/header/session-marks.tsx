// The small marks a session is drawn with: status dot and pill, folder, pin, tags.
import { SessionStatusColor, STATUS_LABEL } from '../StatusDot';
import { NEEDS_ANSWER_LABEL } from '../../../shared/notify-user';
import { Tooltip } from '../ui';
import { useClockText } from '../../hooks/useSecondsTick';
import { useSessionMetaView } from '../../state/session-meta-view';
import { PinIcon } from '../tags/PinIcon';
import { NotePageGlyph } from '../tags/glyphs';
import { TagChip, TagStack } from '../tags/TagChip';
import type { TagRecord } from '../../../shared/tags';

/* Status dot colors. WHY data-status on the dot: float chrome swaps each colour
   for one tuned to the wallpaper behind it (styles/float-chrome.css). */
const DOT_BG: Record<SessionStatusColor, string> = {
  green: 'bg-green-400',
  red: 'bg-red-400',
  // Amber is the "needs attention" convention; bg-amber-400 (#fbbf24) reads as
  // the same status on every surface that draws this strip (the buddy's too).
  amber: 'bg-amber-400',
  blue: 'bg-blue-400',
  gray: 'bg-gray-500',
};

export const GLOW_SHADOW: Record<SessionStatusColor, string> = {
  green: '0 0 6px rgba(76,175,80,0.35)',
  red: '0 0 6px rgba(221,68,68,0.35)',
  amber: '0 0 6px rgba(245,166,35,0.35)',
  blue: '0 0 6px rgba(96,165,250,0.35)',
  gray: 'none',
};

// WHY: `INDICATOR_COLOR` was the pre-tailwind status-dot palette. The strip
// switched to theme-driven classes; the object was left behind. Removed in the
// 2026-08-06 unused-code sweep.

export function SessionDot({ color, isActive }: { color: SessionStatusColor; isActive: boolean }) {
  const breathing = color !== 'gray';
  return (
    <span className="relative inline-flex items-center justify-center w-2.5 h-2.5 shrink-0">
      <span
        data-status={color} className={`session-dot relative w-2 h-2 rounded-full ${DOT_BG[color]}`}
        // Perf: steps(8) instead of ease-in-out. This dot breathes whenever the
        // session isn't gray — i.e. for every non-idle session, in the
        // always-visible header — and on a 180Hz panel a smoothly-animating
        // element costs ~29% of one CPU core (Chromium presents a frame per
        // refresh; measured 2026-07-30, cost is per-frame not per-element).
        // steps(8) = 8 opacity changes/sec: measured 3x cheaper, and visually
        // indistinguishable on an 8px dot. See the .animate-pulse comment in
        // globals.css + docs/archive/investigations/2026-07-30-idle-cpu-burn.md
        style={breathing ? { animation: 'breathe 2s steps(8) infinite' } : { opacity: isActive ? 1 : 0.5 }}
      />
    </span>
  );
}

/* ── Status pill ─────────────────────────────────────────── */

// P-8 (2026-08-28): the menu used to show the bare dot and nothing else, so the
// colour was the whole message and you had to remember what amber meant. The
// pill says it in words. Background and border are the dot's own colour at low
// strength; the WORD is the theme's text colour, because the dot palette is
// fixed (bg-green-400 and friends) and a green word on a pale theme measured
// well under a readable contrast.
const STATUS_PILL: Record<SessionStatusColor, string> = {
  green: 'bg-green-400/15 border-green-400/30',
  red: 'bg-red-400/15 border-red-400/30',
  amber: 'bg-amber-400/15 border-amber-400/30',
  blue: 'bg-blue-400/15 border-blue-400/30',
  gray: 'bg-gray-500/15 border-gray-500/30',
};

/** `note`: the assistant's own words for its light (SessionSummary.note), shown instead of the usual ones. They belong to
 *  the light they were written for: blue, and a red that only waits for an answer. */
export function StatusPill({ color, isActive, note, lastMessageAt }: { color: SessionStatusColor; isActive: boolean; note?: string; lastMessageAt?: number }) {
  const label = color === 'blue' || (color === 'red' && note === NEEDS_ANSWER_LABEL) ? note : undefined;
  // Only the idle pill shows an age.
  const showAge = color === 'gray' && lastMessageAt != null && label == null;
  const age = useClockText(showAge, (now) => (showAge ? formatIdleAge(now - lastMessageAt!) : ''));
  const text = label ?? (showAge ? `${age} ${STATUS_LABEL[color]}` : STATUS_LABEL[color]);
  return (
    <span className={`shrink-0 inline-flex items-center gap-1 pl-1 pr-1.5 py-0.25 rounded-full border text-4xs leading-none text-fg-2 ${STATUS_PILL[color]}`}>
      <SessionDot color={color} isActive={isActive} />
      {text}
    </span>
  );
}

/** "10m", "3h", "2d" — short so the pill never pushes the name off a phone row. Days all the way past a week.
 *  WHY at least 1m (Destin, 2026-12-21: "just show 1m immediately? no bare idle or 0m"). */
function formatIdleAge(ms: number): string {
  const mins = Math.max(1, Math.floor(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/* ── Project folder mark ─────────────────────────────────── */

export function FolderMark({ className = '' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 7.5A1.5 1.5 0 014.5 6h4l2 2.5h7A1.5 1.5 0 0119 10v7a1.5 1.5 0 01-1.5 1.5h-13A1.5 1.5 0 013 17V7.5z" />
    </svg>
  );
}

/* ── Tag marks (a named chip per tag, plus a page when there is a note) ── */

// The tags a session carries, as the same named chips the tag picker and the
// Resume Browser card use — spelled out, not colour-coded dots (Destin, P-8
// review 2, 2026-08-28: "tags should not be dots, but full chips with spelled
// names"). Pinned (the Priority flag) is not a tag: it shows as PinMark by the
// status pill.

/** The pin beside a pinned session's status pill (pick-menus-4#PM4-3: "by the status,
 *  but use the pinned icon from the pinned pill"). Pinned = the stored `priority` flag. */
export function PinMark({ sessionId }: { sessionId: string }) {
  // Display-only: the shared copy, not an editing hook per row (see state/session-meta-view.ts).
  const meta = useSessionMetaView(sessionId);
  if (!meta.flags.priority) return null;
  return <Tooltip text="Pinned to top"><span className="shrink-0 flex items-center"><PinIcon className="w-3 h-3 text-fg-2" /></span></Tooltip>;
}

export function SessionTagMarks({ sessionId, byId }: { sessionId: string; byId: Map<string, TagRecord> }) {
  // WHY the shared view (hitch audit 2026-11-27): an editing hook per row re-asked the backend on EVERY open, twice per
  // row (with PinMark), and each late answer re-rendered its row mid-animation. The shared copy is fetched once per
  // session and kept, so a reopen draws the chips on its first frame.
  const meta = useSessionMetaView(sessionId);
  const applied = [...meta.tags].map((id) => byId.get(id)).filter((t): t is TagRecord => !!t);
  // Pinned is not a tag any more (pick-menus-2#PM2-3): PinMark shows it by the status.
  if (applied.length === 0 && !meta.note) return null;
  return (
    <span className="shrink-0 flex items-center gap-1">
      {/* Three or more tags fold into one stacked-icons button that rolls out on hover
          (pick-menus-6#PM6-1), so a row never pushes the status pill off its line. */}
      {applied.length >= 3
        ? <TagStack tags={applied} />
        : applied.map((t) => <TagChip key={t.id} tag={t} />)}
      {meta.note && (
        <Tooltip text="This session has a note">
        <span className="flex items-center">
          <NotePageGlyph className="w-3 h-3 text-fg-faint" />
        </span>
        </Tooltip>
      )}
    </span>
  );
}

/* ── Drag grip icon (6-dot braille pattern) ──────────────── */

export function DragGrip() {
  return (
    <svg className="w-3 h-3 text-fg-faint" viewBox="0 0 12 16" fill="currentColor">
      <circle cx="3.5" cy="2" r="1.2" />
      <circle cx="8.5" cy="2" r="1.2" />
      <circle cx="3.5" cy="8" r="1.2" />
      <circle cx="8.5" cy="8" r="1.2" />
      <circle cx="3.5" cy="14" r="1.2" />
      <circle cx="8.5" cy="14" r="1.2" />
    </svg>
  );
}

export function SessionName({ name }: { name: string }) {
  return (
    <Tooltip text={name}>
    <span className="block truncate leading-snug text-sm-tight">
      {name}
    </span>
    </Tooltip>
  );
}

export interface SessionEntry {
  id: string;
  name: string;
  cwd: string;
  permissionMode: string;
  // Which runtime backend this session runs — 'claude' (default), 'native' or
  // 'shell'. With harnessId and model, drives the "Claude Code · Sonnet" /
  // "YouCoded Coder · DeepSeek R1" / "Terminal · fish" line under the name in
  // the All Sessions menu (session-runtime-label.ts). Nothing on the pill itself.
  provider?: string;
  // Resolved native preset id ('assistant' | 'coder', post legacy-mapping).
  // Absent for Claude sessions.
  harnessId?: string;
  // Model id the session runs on — a Claude alias or a native model id.
  model?: string;
  // provider='shell' only — the shell that was spawned ('fish'), which the
  // All Sessions menu shows where a model would otherwise go.
  shellName?: string;
  // Last message from either side (SessionInfo.lastMessageAt): the idle pill's "Idle · 10m".
  lastMessageAt?: number;
  /** SessionSummary.note, for StatusPill. */
  note?: string;
}

/** Every open window and the chats in it, as the menu and the pill's "Move to" list them. */
export interface WindowDirectory {
  leaderWindowId: number;
  windows: { window: { id: number; label: string; createdAt: number }; sessions: SessionEntry[] }[];
}
