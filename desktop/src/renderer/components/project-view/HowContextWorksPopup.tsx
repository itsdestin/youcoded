// HowContextWorksPopup — the "How context works" teaching popup, opened from a Context-tab
// group's (i) button: a page list beside the chosen page. Timing is spelled out in words, the
// same vocabulary ContextTab uses.
import React, { useState } from 'react';
import { Dialog, FoldRow, SectionLabel } from '../ui';

// `overview` is the broad→specific stack; the other four are per-kind deep dives.
type InfoTabId = 'overview' | 'claude' | 'agents' | 'rules' | 'memory';

interface HowContextWorksPopupProps {
  initialTab: InfoTabId;
  onClose: () => void;
}

// ── Inline icons ─────────────────────────────────────────────────────────────
type IconProps = { size?: number };

function LayoutIcon({ size = 16 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 3h18v18H3z" />
      <path d="M3 9h18" />
      <path d="M9 21V9" />
    </svg>
  );
}

function DocIcon({ size = 16 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6" />
    </svg>
  );
}

function ListIcon({ size = 16 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 6h13" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M3 6h.01" />
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
    </svg>
  );
}

function BrainIcon({ size = 16 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 5a3 3 0 0 0-3 3 3 3 0 0 0-3 3 3 3 0 0 0 1 5 3 3 0 0 0 5 1 3 3 0 0 0 5-1 3 3 0 0 0 1-5 3 3 0 0 0-3-3 3 3 0 0 0-3-3Z" />
    </svg>
  );
}

function GlobeIcon({ size = 16 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z" />
      <path d="M2 12h20" />
      <path d="M12 2a15 15 0 0 1 0 20" />
      <path d="M12 2a15 15 0 0 0 0 20" />
    </svg>
  );
}

function InfoIcon({ size = 16 }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Z" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}


// Per-tab nav metadata.
const INFO_TABS: { id: InfoTabId; label: string; Icon: React.ComponentType<IconProps> }[] = [
  { id: 'overview', label: 'Overview', Icon: LayoutIcon },
  // Plain names; the file names sit in each page's fold.
  { id: 'claude', label: 'Instructions', Icon: DocIcon },
  { id: 'agents', label: 'Other AI tools', Icon: DocIcon },
  { id: 'rules', label: 'Rules', Icon: ListIcon },
  { id: 'memory', label: 'Memory', Icon: BrainIcon },
];

// ── Reusable sub-components for the topic pages ─────────────────────────────

// The design guide's section heading.
function MicroLabel({ children }: { children: React.ReactNode }) {
  return <SectionLabel>{children}</SectionLabel>;
}

// Topic page: icon header + facts strip + What/When sections + example block.
interface TopicPageData {
  Icon: React.ComponentType<IconProps>;
  heading: string;
  tag: string;            // one-line subtitle
  facts: [string, string][];   // [label, value] pairs in the facts strip
  secs: [string, string][];    // [heading, body] What/When sections
  files: string;               // where it is kept, inside the fold
  example: string;             // fenced code block content, inside the fold
}

function TopicPage({ data }: { data: TopicPageData }) {
  const { Icon } = data;
  return (
    <div>
      {/* Icon header */}
      <div className="flex items-start gap-3 mb-4">
        <span className="w-10 h-10 rounded-lg bg-inset border border-edge-dim inline-flex items-center justify-center text-fg-dim shrink-0">
          <Icon size={20} />
        </span>
        <div className="min-w-0">
          {/* text-base: it must not be bigger than the popup's title. */}
          <h3 className="text-base font-medium text-fg leading-tight">{data.heading}</h3>
          <p className="text-xs text-fg-muted mt-0.5">{data.tag}</p>
        </div>
      </div>

      {/* Facts strip: Scope · When it loads */}
      {/* No divider: no line crosses a popup. */}
      <div className="flex flex-wrap gap-x-6 gap-y-2 mb-5">
        {data.facts.map(([label, value]) => (
          <div key={label}>
            <MicroLabel>{label}</MicroLabel>
            <div className="text-xs text-fg-2 mt-0.5">{value}</div>
          </div>
        ))}
      </div>

      {/* What / When sections */}
      {data.secs.map(([heading, body]) => (
        <div key={heading} className="mb-3.5">
          <MicroLabel>{heading}</MicroLabel>
          <p className="text-sm-tight text-fg-2 leading-relaxed mt-1">{body}</p>
        </div>
      ))}

      <FoldRow title="File names and an example">
        <p className="text-xs text-fg-muted break-words">{data.files}</p>
        {/* The scroll fade is a mask, so the frame sits outside the <pre> or it would fade too. */}
        <div className="bg-inset border border-edge-dim rounded-lg overflow-hidden mt-1.5">
          <pre className="scroll-mask-x p-3 text-xs font-mono text-fg-2 overflow-x-auto whitespace-pre leading-relaxed mb-0">
            {data.example}
          </pre>
        </div>
      </FoldRow>
    </div>
  );
}

// ── Topic page data ──────────────────────────────────────────────────────────
const CLAUDE_PAGE: TopicPageData = {
  Icon: DocIcon,
  heading: 'Instructions',
  tag: 'Your standing instructions for a project.',
  facts: [
    ['Scope', 'Project or every project'],
    ['When it loads', 'Every conversation'],
  ],
  secs: [
    ['What it is', 'Your main instructions for a project. The assistant treats them like standing orders: what you are working on, things to avoid, and how you like work done.'],
    ['When the assistant reads them', 'At the start of every conversation in that folder. Instructions for every project apply everywhere. They are always loaded, so keep them short.'],
  ],
  files: 'CLAUDE.md in the project folder. For every project: ~/.claude/CLAUDE.md',
  example: [
    '# My thesis',
    '',
    '- Explain things in plain words first',
    '- Give page numbers for every quote',
    '- Ask before changing my drafts',
  ].join('\n'),
};

const AGENTS_PAGE: TopicPageData = {
  Icon: DocIcon,
  heading: 'Other AI tools',
  tag: 'Instructions that other AI tools read too.',
  facts: [
    ['Scope', 'Project'],
    ['When it loads', 'Every conversation'],
  ],
  secs: [
    ['What it is', 'The same kind of instructions, in a file that other AI tools also read, such as opencode, Codex and Cursor.'],
    ['When to use it', 'Only if you use those tools on the same folder. If a folder has both files, chats on models other than Claude Code read this one.'],
  ],
  files: 'AGENTS.md in the project folder.',
  example: [
    'Build:  npm run build',
    'Test:   npm test',
    'Style:  2-space indent',
  ].join('\n'),
};

const RULES_PAGE: TopicPageData = {
  Icon: ListIcon,
  heading: 'Rules',
  tag: 'Instructions that load only when they’re relevant.',
  facts: [
    ['Scope', 'Project or every project'],
    ['When it loads', 'Only for matching files'],
  ],
  secs: [
    ['What it is', 'Short instruction files for certain files or folders, for example “only when working on the chapters”.'],
    ['Why they help', 'They keep your main instructions short, and the detail arrives exactly when it is needed.'],
  ],
  files: '.claude/rules/ in the project folder. The paths lines say which files a rule is for.',
  // The paths: frontmatter is what makes a rule conditional, so the example keeps it.
  example: [
    '---',
    'paths:',
    '  - "chapters/**"',
    '---',
    '',
    'Use British spelling and footnote citations.',
  ].join('\n'),
};

// WHY "Claude Code" by name: only its chats save or read these notes.
const MEMORY_PAGE: TopicPageData = {
  Icon: BrainIcon,
  heading: 'Memory',
  tag: 'What Claude Code remembers, and recalls when it helps.',
  facts: [
    ['Scope', 'This project only'],
    ['When it loads', 'Recalled when relevant'],
  ],
  secs: [
    ['What it is', 'Short notes saved so things are not learned twice: your preferences, decisions you have made, and recurring problems. Only Claude Code chats save and read them.'],
    ['How they are saved', 'Claude Code decides what is worth keeping, usually something lasting that it could not just read again from your files. You don’t have to ask.'],
    ['How they are recalled', 'It doesn’t search on demand. A list of the notes loads at the start of every conversation, and the ones that look relevant are read.'],
    ['Where they live', 'Saved for this project only. What is learned here stays here.'],
  ],
  files: 'MEMORY.md is the list; each note is its own file.',
  example: [
    '---',
    'type: feedback',
    '---',
    '',
    'Prefers short answers with one example.',
  ].join('\n'),
};

// ── Overview page: the broad→specific load stack + "more specific wins" ──────
interface OverviewLayer {
  Icon: React.ComponentType<IconProps>;
  label: string;
  timing: string;
}
// Labels match the "Instructions & memories" tab.
const OVERVIEW_LAYERS: OverviewLayer[] = [
  { Icon: GlobeIcon, label: 'Global instructions', timing: 'Always · every project' },
  { Icon: DocIcon, label: 'Project instructions', timing: 'Always · this folder · overrides global' },
  { Icon: ListIcon, label: 'Rules', timing: 'Only when you touch matching files' },
  { Icon: BrainIcon, label: 'Memory', timing: 'Claude Code chats · when relevant' },
];

const OVERVIEW_FILES: [string, string][] = [
  ['Global instructions', '~/.claude/CLAUDE.md'],
  ['Project instructions', 'CLAUDE.md or AGENTS.md'],
  ['Rules', '.claude/rules/'],
  ['Memory', 'MEMORY.md and the saved notes'],
];

function OverviewPage() {
  return (
    <div>
      {/* No second heading: the popup title already says it. */}
      <p className="text-xs text-fg-muted mb-4">
        Everything the assistant reads before it starts, and which wins when they disagree.
      </p>
      <p className="text-sm-tight text-fg-2 leading-relaxed mb-3.5">
        The assistant learns about your project from several places, all loaded
        automatically. They stack from broad to specific:
      </p>

      {/* Broad → specific stack, connected top-to-bottom */}
      <div className="flex flex-col gap-2">
        {OVERVIEW_LAYERS.map((l, i) => {
          const { Icon } = l;
          return (
            <React.Fragment key={l.label}>
              <div className="flex items-center gap-3 p-3 rounded-lg bg-panel border border-edge-dim">
                <span className="w-9 h-9 rounded-md bg-inset border border-edge-dim inline-flex items-center justify-center text-fg-dim shrink-0">
                  <Icon size={17} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-fg">{l.label}</div>
                </div>
                <div className="text-xs text-fg-dim text-right shrink-0 max-w-52.5">
                  {l.timing}
                </div>
              </div>
              {i < OVERVIEW_LAYERS.length - 1 && (
                <div className="pl-7.5 text-fg-faint text-xs leading-none py-0.5">↓</div>
              )}
            </React.Fragment>
          );
        })}
      </div>

      {/* "More specific wins" precedence callout */}
      <div className="mt-4 flex gap-2.5 p-3 rounded-lg bg-inset border border-edge-dim text-xs text-fg-2 leading-relaxed">
        <span className="text-fg-dim shrink-0 mt-px">
          <InfoIcon size={16} />
        </span>
        <div>
          <strong className="text-fg">When two files disagree, the more specific one wins.</strong>{' '}
          A project’s instructions override the global ones; always-on instructions take priority
          over rules and recalled memory.
        </div>
      </div>

      <FoldRow title="File names" className="mt-3">
        {OVERVIEW_FILES.map(([name, files]) => (
          <p key={name} className="text-xs text-fg-muted break-words"><span className="text-fg-2">{name}:</span> {files}</p>
        ))}
      </FoldRow>
    </div>
  );
}

// Every tab id resolves to a page.
function renderPage(tab: InfoTabId): React.ReactNode {
  switch (tab) {
    case 'overview':
      return <OverviewPage />;
    case 'claude':
      return <TopicPage data={CLAUDE_PAGE} />;
    case 'agents':
      return <TopicPage data={AGENTS_PAGE} />;
    case 'rules':
      return <TopicPage data={RULES_PAGE} />;
    case 'memory':
      return <TopicPage data={MEMORY_PAGE} />;
    default:
      // An unknown id renders the Overview rather than crashing.
      return <OverviewPage />;
  }
}

export function HowContextWorksPopup({ initialTab, onClose }: HowContextWorksPopupProps) {
  const [activeTab, setActiveTab] = useState<InfoTabId>(initialTab);

  // The shared Dialog owns the title, ✕ and Esc; the two-pane body scrolls itself.
  return (
    <Dialog
      open
      onClose={onClose}
      title="How context works"
      size="wide"
      fill
      scrollBody={false}
      screen="projects/context/how"
    >
        {/* Body: left nav + scrollable content */}
        {/* Below 640px the nav becomes a horizontal strip on top; beside the page it left ~136px. */}
        <div className="flex-1 flex flex-col sm:flex-row min-h-0 gap-2 sm:gap-0">
          {/* Left nav column */}
          {/* The scroll fade is a mask: it goes on an inner box so the divider is not faded. */}
          <div className="w-full sm:w-[190px] shrink-0 sm:border-r border-edge-dim flex min-h-0">
          <aside className="scroll-mask flex-1 min-w-0 min-h-0 p-2 flex flex-row sm:flex-col gap-1 overflow-x-auto sm:overflow-x-visible overflow-y-auto no-scrollbar sm:[scrollbar-width:auto]">
            {INFO_TABS.map((t) => {
              const active = t.id === activeTab;
              const { Icon } = t;
              return (
                <button
                  key={t.id}
                  type="button"
                  // Keeps the tabs a scrolling strip on narrow.
                  className={`w-auto sm:w-full shrink-0 whitespace-nowrap text-left flex items-center gap-2.5 px-3 py-2 rounded-md text-sm-tight transition-colors ${
                    active
                      ? 'bg-inset text-fg font-medium'
                      : 'text-fg-2 hover:bg-inset hover:text-fg'
                  }`}
                  onClick={() => setActiveTab(t.id)}
                >
                  <span className={active ? 'text-fg' : 'text-fg-muted'}>
                    <Icon size={15} />
                  </span>
                  {t.label}
                </button>
              );
            })}
          </aside>
          </div>

          {/* Scrollable content column */}
          <div className="scroll-mask flex-1 overflow-y-auto px-3 py-4 sm:px-5 sm:py-5 min-w-0">
            {renderPage(activeTab)}
          </div>
        </div>
    </Dialog>
  );
}
