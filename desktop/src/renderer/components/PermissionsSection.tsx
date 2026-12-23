import { useCallback, useEffect, useState } from 'react';
import { useEscClose } from '../hooks/use-esc-close';
import {
  Button,
  Callout,
  CARD_LEVEL_1,
  CARD_LEVEL_2,
  EmptyState,
  ErrorState,
  FieldError,
  FOCUS_RING,
  LoadingState,
  SectionLabel,
  SettingRow,
  Toggle,
} from './ui';
import { BugReportPopup, type ReportContext } from './development/BugReportPopup';
import {
  describeRule,
  broadNote,
  anyTextNote,
  narrowedNote,
  wideDownloadNote,
  ruleKind,
  RULE_KIND_ORDER,
  RULE_KIND_LABEL,
  type RuleKind,
} from './permissions/describe-rule';
import { agyScopeFolder } from '../../shared/agy-rule-scope';
import { CROSS_PROJECT_SLUG } from '../../shared/permission-types';
import { BACKUP_WARNING } from './backup-warning-copy';
import { NeverAskCommands } from './permissions/NeverAskCommands';
import { useAgySetUp } from '../hooks/useAgySetUp';
import type {
  NativePermissionMode,
  PermissionRule,
  StoredProject,
  StoredRule,
} from '../../shared/permission-types';

// Settings → Permissions: how much a native session checks with you, what it always asks
// about, and every "Always allow" it remembered, revocable. One screen, no drill-in; an
// overview, not a flat log (approvals sit inside folder cards, grouped by kind).
// Explanatory prose lives behind the (i) (permissions-explainer.ts). No mode control:
// the mode belongs to a conversation and is set from the status-bar chip.
// Not gated on window.claude.native.supported: revoking must work over remote access.
// No `sm:` breakpoints: the panel dialog never gets wider than 420px.


/** The folder card's top band. Not a <SettingRow>: it cannot carry `aria-expanded`.
 *  No hover tint of its own (it stops in a hard line); the whole card lights instead. */
const FOLDER_HEADER = `w-full flex items-center gap-3 px-3 py-2 text-left cursor-pointer ${FOCUS_RING}`;

/** Rows shown per kind before "Show all N". Hiding a single row behind a click
 *  does not pay for the click, so the cut only applies above ROWS_PER_KIND + 1. */
const ROWS_PER_KIND = 5;

// REFERENCE, NOT A CONTROL: mode is per-conversation state with no app-wide default, so the
// modes are plain definitions (the permissions-section test asserts nothing is clickable).
// Names match the status-bar chip.
const MODES: readonly { id: NativePermissionMode; label: string; line: string }[] = [
  {
    id: 'ask',
    label: 'Ask first',
    // Looking-only commands (ls, git status…) also run without asking — see NeverAskCommands.
    line: 'Checks with you before changing a file, running a command or visiting a new website. Reading and searching inside your project, and look-only commands, never interrupt you.',
  },
  {
    id: 'auto-edit',
    label: 'Auto edit',
    line: 'Changes files without asking. Still checks before running a command, except look-only ones.',
  },
  {
    id: 'plan',
    label: 'Plan',
    line: 'Reads and searches, but changes no files and runs no commands. It shows you a plan first; Approve goes back to the mode you were in and carries it out.',
  },
  {
    id: 'full-auto',
    label: 'Full auto',
    // The list is "the exception", not "cannot be turned off": its entries are `ask`, so a
    // remembered "Always allow" outranks them. It is also not complete ("can't catch everything"),
    // the same claim as the first-time Full auto warning (first-time-warnings.ts).
    line: 'Works without checking with you, so you can leave it running. It still asks before these, but they can’t catch everything:',
  },
];

/** Full auto's line while the automatic check is on. Never "safe": the check misses things. */
const CHECKED_LINE = 'Works on its own, so you can leave it running. Commands and connected-service actions that change things are checked first, and some are stopped. It still asks before these, and neither can catch everything:';

/** The Full auto check switch: null until read, so nothing promises a check that may be off. */
function useAutoCheck() {
  // Read off `native`, so absent where the built-in assistant is not.
  const supported = window.claude.native?.supported === true;
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; retry: () => void } | null>(null);
  const load = useCallback(async () => {
    setProblem(null);
    try {
      const value = await window.claude.native.getAutoCheck();
      if (typeof value !== 'boolean') throw new Error('no answer');
      setOn(value);
    } catch {
      setProblem({ text: "Whether the extra check is on couldn't be loaded.", retry: () => void load() });
    }
  }, []);
  const save = useCallback(async (next: boolean) => {
    setProblem(null);
    setBusy(true);
    try {
      const value = await window.claude.native.setAutoCheck(next);
      if (typeof value !== 'boolean') throw new Error('no answer');
      setOn(value);
    } catch {
      setProblem({ text: "That change couldn't be saved. Your previous setting is kept.", retry: () => void save(next) });
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => { if (supported) void load(); }, [supported, load]);
  return { supported, on, busy, problem, save };
}

/** Said under Full auto: an Antigravity chat's Auto is not this mode, and its list does not apply there. */
const AGY_AUTO_NOTE = 'In an Antigravity chat, Auto is Antigravity\'s own mode: it decides what to run without asking you, these included.';

/** The hardcoded always-ask list (DESTRUCTIVE_DENY_LIST), in the user's words. Keep it in the
 *  body: it is the only place the app says this. Repeated verbatim by first-time-warnings.ts. */
export const ALWAYS_ASKS: readonly string[] = [
  'Deleting files or folders',
  'Sending your work to a shared code repository',
  "Throwing away changes you haven't saved anywhere else",
  "Anything needing an administrator password",
];

// ── Small helpers ────────────────────────────────────────────────────────────

/** A readable name per folder. A worktree and its parent repo can share a basename, so
 *  colliding names grow by one parent folder until unique. Folders with no recorded cwd
 *  are absent; the caller falls back to the slug. */
function folderNames(projects: StoredProject[]): Map<string, string> {
  // Split on BOTH separators — a cwd recorded on Windows uses backslashes.
  const segments = new Map<string, string[]>();
  for (const project of projects) {
    if (!project.cwd) continue;
    const parts = project.cwd.split(/[\\/]+/).filter(Boolean);
    if (parts.length > 0) segments.set(project.slug, parts);
  }

  const depth = new Map<string, number>();
  for (const slug of segments.keys()) depth.set(slug, 1);

  const nameOf = (slug: string): string => {
    const parts = segments.get(slug)!;
    const want = Math.min(depth.get(slug)!, parts.length);
    return parts.slice(parts.length - want).join('/');
  };

  const deepest = Math.max(1, ...[...segments.values()].map((parts) => parts.length));
  for (let pass = 0; pass < deepest; pass++) {
    const bySlug = new Map<string, string[]>();
    for (const slug of segments.keys()) {
      const name = nameOf(slug);
      bySlug.set(name, [...(bySlug.get(name) ?? []), slug]);
    }
    let widened = false;
    for (const colliding of bySlug.values()) {
      if (colliding.length < 2) continue;
      for (const slug of colliding) {
        const room = segments.get(slug)!.length;
        const current = depth.get(slug)!;
        if (current < room) {
          depth.set(slug, current + 1);
          widened = true;
        }
      }
    }
    if (!widened) break;
  }

  const names = new Map<string, string>();
  for (const slug of segments.keys()) names.set(slug, nameOf(slug));
  return names;
}

/** "Approved Jul 27, 2026", or nothing at all. Rules written before this screen
 *  existed carry no date, and a missing date is shown as missing, never as today. */
function grantedLabel(grantedAt?: string): string | null {
  if (!grantedAt) return null;
  const when = new Date(grantedAt);
  if (Number.isNaN(when.getTime())) return null;
  return `Approved ${when.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
}

/** React list key: the same identity the removal API matches on (sameRule), including
 *  `match` and `specialist`, so otherwise-equal grants do not collide. */
function ruleKey(rule: PermissionRule): string {
  return `${rule.tool}::${rule.pattern ?? ''}::${rule.action}::${rule.match ?? ''}::${rule.specialist ?? ''}`;
}

/** Send the backend a bare PermissionRule (no grantedAt). `match` and `specialist` must stay:
 *  without them the remove matcher would hit the wrong rule or silently find none. */
function toPermissionRule(rule: StoredRule): PermissionRule {
  return {
    tool: rule.tool,
    ...(rule.pattern !== undefined ? { pattern: rule.pattern } : {}),
    action: rule.action,
    ...(rule.match !== undefined ? { match: rule.match } : {}),
    ...(rule.specialist !== undefined ? { specialist: rule.specialist } : {}),
  };
}

/** Names an approval for its buttons' accessible names. */
function plainName(rule: StoredRule): string {
  const described = describeRule(rule);
  return described.subject !== undefined ? `${described.verb} ${described.subject}` : described.verb;
}

/** Split a folder's approvals into the four kind buckets, preserving order. */
function groupByKind(rules: StoredRule[]): Record<RuleKind, StoredRule[]> {
  const out: Record<RuleKind, StoredRule[]> = { commands: [], files: [], connections: [], other: [] };
  for (const rule of rules) out[ruleKind(rule)].push(rule);
  return out;
}

// ── The screen ───────────────────────────────────────────────────────────────

export default function PermissionsSection() {
  // WHY: the Antigravity sentences are only for people who can have Antigravity chats (useAgySetUp).
  const agySetUp = useAgySetUp();
  const autoCheck = useAutoCheck();
  const [projects, setProjects] = useState<StoredProject[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  // Both ErrorState actions open the one bug-report popup.
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);

  const refresh = useCallback(async () => {
    try {
      const list = await window.claude.permissions.list();
      setProjects(Array.isArray(list) ? list : []);
      setLoadFailed(false);
    } catch {
      // No guessed cause: we do not know why it failed (docs/error-message-standards.md).
      setLoadFailed(true);
      setProjects((prev) => prev ?? []);
    }
  }, []);

  // The only load trigger: <Dialog> unmounts when closed, so every open re-reads the list.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Antigravity's saved answers are filed apart (shared/agy-rule-scope.ts). Named in a separate pass:
  // both can hold the same folder, and one list would lengthen two names that can never differ.
  const agyFolder = (p: StoredProject) => agyScopeFolder(p.cwd);
  const names = projects ? folderNames(projects.filter((p) => agyFolder(p) === null)) : new Map<string, string>();
  for (const [slug, name] of folderNames((projects ?? []).flatMap((p) => { const cwd = agyFolder(p); return cwd === null ? [] : [{ ...p, cwd }]; }))) names.set(slug, `${name} (Antigravity)`);
  const withRules = (projects ?? []).filter((project) => project.rules.length > 0);
  // Older grants that now cover less (see describe-rule.ts narrowedNote).
  const narrowedCount = withRules.reduce((n, p) => n + p.rules.filter((r) => narrowedNote(r) !== null).length, 0);
  // Per-device convenience only; if storage is unavailable the note just shows again.
  const [narrowedSeen, setNarrowedSeen] = useState(() => {
    try { return localStorage.getItem('youcoded-narrowed-grants-seen') === '1'; } catch { return false; }
  });
  const dismissNarrowed = () => {
    setNarrowedSeen(true);
    try { localStorage.setItem('youcoded-narrowed-grants-seen', '1'); } catch { /* shows again next time */ }
  };
  // The cross-project bucket applies everywhere, so it reads first.
  const ordered = [
    ...withRules.filter((project) => project.slug === CROSS_PROJECT_SLUG),
    ...withRules.filter((project) => project.slug !== CROSS_PROJECT_SLUG),
  ];

  return (
    // No opening paragraph: the dialog title and section labels say it; prose lives behind the (i).
    <section className="space-y-4">
      {/* The modes and the always-asks list share ONE card, so Full auto's "except the list
          below" points inside the same box. */}
      <div>
        <SectionLabel className="mb-2">Permission modes</SectionLabel>
        <div className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-2.5`}>
          {/* Backup warning, always shown, at the top of the modes card. No button: this card
              stays free of controls. Words shared with the tour. */}
          <Callout tone="info">
            <span className="text-2xs leading-relaxed">{BACKUP_WARNING}</span>
          </Callout>
            {MODES.map((m) => (
              <div key={m.id}>
                <p className="text-2xs text-fg-2 leading-relaxed">
                  <span className="font-medium text-fg">{m.label}</span>
                  {' — '}
                  {m.id === 'full-auto' && autoCheck.on ? CHECKED_LINE : m.line}
                </p>
                {/* The always-asks list hangs off Full auto only: the other modes already ask before
                    every command. Plain text, not rows: nothing here can be toggled or removed. */}
                {m.id === 'full-auto' && (
                  <>
                    <ul className="mt-1.5 text-2xs text-fg-2 leading-relaxed list-disc pl-4 space-y-1">
                      {ALWAYS_ASKS.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                    {/* Antigravity's Auto is its own mode and asks about none of the list above. */}
                    {agySetUp && <p className="mt-1.5 text-2xs text-fg-2 leading-relaxed">{AGY_AUTO_NOTE}</p>}
                  </>
                )}
              </div>
            ))}
          <p className="text-3xs text-fg-muted">
            Each conversation has its own mode. Change it from the bar at the bottom of the chat.
          </p>
        </div>
        {/* Its own row under Full auto: the card above stays reference text with no controls. */}
        {autoCheck.supported && (
          <div className="mt-2 space-y-2">
            <SettingRow
              variant="item"
              title="Extra check in Full auto"
              description="Off unless you turn it on. Looks at commands and connected-service actions before they run. Not at browser clicks, web searches, ordinary file edits in the project or short web addresses. Adds a few seconds and some cost, and can miss things."
              control={
                <Toggle
                  checked={autoCheck.on === true}
                  disabled={autoCheck.on === null || autoCheck.busy}
                  onChange={(next) => void autoCheck.save(next)}
                  aria-label="Extra check in Full auto"
                />
              }
            />
            {autoCheck.problem && <ErrorState variant="inline" message={autoCheck.problem.text} onRetry={autoCheck.problem.retry} />}
          </div>
        )}
      </div>

      <NeverAskCommands agySetUp={agySetUp} />

      <div>
        <SectionLabel className="mb-2">Always allowed</SectionLabel>

        {/* "Things", not "commands": the list also holds file edits and connections. */}
        <div className={`${CARD_LEVEL_1} p-2.5 space-y-2.5`}>
            <p className="text-2xs text-fg-dim leading-relaxed">
              Things you chose &ldquo;Always allow&rdquo; for. Your assistant stops asking before each of
              these. {autoCheck.on
                ? <>In Full auto, the automatic check skips them too. An &ldquo;Always allow&rdquo; on one of the four above removes that stop as well.</>
                : autoCheck.problem ? null : <>Full auto never asks anyway, except for the four above &mdash; and an &ldquo;Always allow&rdquo; on one of those removes even that check.</>}
            </p>

            {narrowedCount > 0 && !narrowedSeen && (
              // Shown only when an older grant was narrowed; "Got it" dismisses for good.
              <Callout tone="info">
                <span className="text-2xs leading-relaxed">
                  {narrowedCount === 1 ? '1 older “Always allow” now covers less' : `${narrowedCount} older “Always allow” choices now cover less`}.
                  {' '}Downloads, plain installs and similar still work. Sending files out, installs that run package setup scripts and a few other risky forms now ask each time. Each one is marked below.
                </span>
                <Button variant="secondary" className="mt-1.5 py-1" onClick={dismissNarrowed}>Got it</Button>
              </Callout>
            )}

            {projects === null ? (
              <LoadingState what="what you've approved" variant="inline" />
            ) : loadFailed ? (
              <ErrorState
                mode="general"
                title="Unable to show what you've approved."
                explainer="Nothing was changed. Diagnosing will collect the app's logs so the assistant can look at what happened."
                onReportBug={() => setReportContext({ surface: 'Settings → Permissions' })}
                onDiagnose={() => setReportContext({ surface: 'Settings → Permissions', diagnose: true })}
              />
            ) : withRules.length === 0 ? (
              <EmptyState
                message={'Nothing yet. When you choose “Always allow” on a request, it shows up here.'}
              />
            ) : (
              <div className="space-y-2">
                {ordered.map((project) => (
                  <FolderCard
                    key={project.slug}
                    project={project}
                    name={names.get(project.slug) ?? null}
                    onChanged={refresh}
                  />
                ))}
              </div>
            )}
        </div>
      </div>


      <BugReportPopup open={!!reportContext} onClose={() => setReportContext(null)} context={reportContext ?? undefined} />
    </section>
  );
}


function FolderCard({
  project,
  name,
  onChanged,
}: {
  project: StoredProject;
  name: string | null;
  onChanged: () => Promise<void>;
}) {
  // Always collapsed on arrival, so the screen's height does not depend on how much was approved.
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // Escape cancels the question, not the whole popup.
  useEscClose(confirming, () => setConfirming(false));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const count = project.rules.length;
  // The cross-project slug is a storage key, not a folder name.
  const everyProject = project.slug === CROSS_PROJECT_SLUG;
  const label = everyProject ? 'All projects' : (name ?? project.slug);
  const groups = groupByKind(project.rules);

  const confirmClear = async () => {
    setBusy(true);
    setNote(null);
    try {
      const hit = await window.claude.permissions.removeProject(project.slug);
      setConfirming(false);
      if (hit) {
        await onChanged();
      } else {
        // false means the list on screen was stale: say so, not report success.
        setNote("These couldn't be found — they may already be gone. Reopen this screen for the current list.");
      }
    } catch {
      setNote('These could not be removed. Nothing was changed.');
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    // One bordered surface holds the folder and its contents.
    <div className={`${CARD_LEVEL_2} overflow-hidden stepped-hover has-[>button:hover]:bg-inset`}>
      {/* The folder name is user data: no uppercase section-label styling. */}
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className={FOLDER_HEADER}>
        <div className="flex-1 min-w-0">
          <div className="text-xs font-medium text-fg truncate">{label}</div>
          {/* The path truncates: folderNames() already made the NAME unique. */}
          {everyProject ? (
            <p className="text-3xs -mt-0.5 text-fg-muted">
              Your own specialists that you always allow. These apply in every folder.
            </p>
          ) : project.cwd ? (
            <p className="text-3xs -mt-0.5 text-fg-muted truncate">{agyScopeFolder(project.cwd) ?? project.cwd}</p>
          ) : (
            <p className="text-3xs -mt-0.5 text-fg-muted">
              {"This folder's location wasn't recorded."}
            </p>
          )}
        </div>
        <span className="text-3xs text-fg-muted shrink-0">
          {count} {open ? '▾' : '▸'}
        </span>
      </button>

      {open && (
        <div className="px-2 pb-2 space-y-3">
          {RULE_KIND_ORDER.filter((kind) => groups[kind].length > 0).map((kind) => (
            <KindGroup key={kind} kind={kind} rules={groups[kind]} slug={project.slug} onChanged={onChanged} />
          ))}

          {/* Bulk removal sits at the bottom, away from the disclosure band; only above one approval. */}
          {count > 1 && (
            <div className="px-0.5">
              {!confirming ? (
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Revoke all ${count} permissions for ${label}`}
                  onClick={() => {
                    setConfirming(true);
                    setNote(null);
                  }}
                >
                  Revoke all {count}
                </Button>
              ) : (
                <div className={`${CARD_LEVEL_2} space-y-2 p-2.5`}>
                  <p className="text-2xs text-fg-dim leading-relaxed">
                    {`Revoke all ${count} for ${label}? You'll be asked again the next time any of them comes up.`}
                  </p>
                  <div className="flex gap-2">
                    <Button
                      variant="secondary"
                      onClick={() => setConfirming(false)}
                      aria-label={`Keep everything approved for ${label}`}
                      className="flex-1 py-2"
                    >
                      Cancel
                    </Button>
                    {/* autoFocus: the trigger just unmounted, so focus would drop to <body>. */}
                    <Button
                      variant="danger"
                      autoFocus
                      disabled={busy}
                      onClick={() => void confirmClear()}
                      aria-label={`Confirm removing everything approved for ${label}`}
                      className="flex-1 py-2"
                    >
                      {busy ? 'Revoking…' : 'Revoke all'}
                    </Button>
                  </div>
                </div>
              )}
              {note && <FieldError as="p" className="mt-1">{note}</FieldError>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── One kind of approval, inside a folder ────────────────────────────────────

function KindGroup({
  kind,
  rules,
  slug,
  onChanged,
}: {
  kind: RuleKind;
  rules: StoredRule[];
  slug: string;
  onChanged: () => Promise<void>;
}) {
  const [showAll, setShowAll] = useState(false);
  // Never hide a single row behind "Show all".
  const visible = showAll || rules.length <= ROWS_PER_KIND + 1 ? rules : rules.slice(0, ROWS_PER_KIND);

  return (
    <div>
      {/* Padding sits on a wrapper: SectionLabel does not allow restyling its spacing. */}
      <div className="px-3">
        <SectionLabel className="mb-2">{RULE_KIND_LABEL[kind]}</SectionLabel>
      </div>
      <div className="space-y-1">
        {visible.map((rule) => (
          <RuleRow key={ruleKey(rule)} slug={slug} rule={rule} onChanged={onChanged} />
        ))}
        {visible.length < rules.length && (
          <div className="px-3">
            <Button variant="secondary" size="sm" onClick={() => setShowAll(true)}>
              Show all {rules.length}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

// ── One remembered approval ──────────────────────────────────────────────────

function RuleRow({
  slug,
  rule,
  onChanged,
}: {
  slug: string;
  rule: StoredRule;
  onChanged: () => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  // Escape cancels the question, not the whole popup.
  useEscClose(confirming, () => setConfirming(false));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const described = describeRule(rule);
  const name = plainName(rule);
  // The broad note only for truly tool-wide grants: on a scoped one it would teach people to
  // ignore it. An older grant that now covers less says so on its row.
  const detail = [described.width === 'tool-wide' ? broadNote(rule.tool) : null, anyTextNote(rule), narrowedNote(rule), wideDownloadNote(rule), grantedLabel(rule.grantedAt)]
    .filter(Boolean)
    .join(' · ');

  const confirmRemove = async () => {
    setBusy(true);
    setNote(null);
    try {
      // The slug, never the cwd: a path cannot be reconstructed from a slug.
      const hit = await window.claude.permissions.remove(slug, toPermissionRule(rule));
      setConfirming(false);
      if (hit) {
        await onChanged();
      } else {
        // Not on disk, so the row was stale: keep it and say so rather than report success.
        setNote("This one couldn't be found — it may already be gone. Reopen this screen for the current list.");
      }
    } catch {
      setNote('This could not be removed. Nothing was changed.');
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <SettingRow
        variant="item"
        title={
          <>
            {described.verb}
            {described.subject !== undefined && (
              <>
                {' '}
                <span className="font-mono text-fg-2 break-all">{described.subject}</span>
              </>
            )}
          </>
        }
        description={detail || undefined}
        // The trigger hides while confirming, so there are never two revoke buttons for one row.
        control={
          confirming ? undefined : (
            <Button
              variant="danger-outline"
              size="sm"
              className="shrink-0"
              aria-label={`Revoke permission: ${name}`}
              onClick={() => {
                setConfirming(true);
                setNote(null);
              }}
            >
              Revoke
            </Button>
          )
        }
      />

      {confirming && (
        <div className={`${CARD_LEVEL_2} mt-1.5 space-y-2 p-2.5`}>
          <p className="text-2xs text-fg-dim leading-relaxed">
            {"You'll be asked the next time this comes up."}
          </p>
          <div className="flex gap-2">
            <Button
              variant="secondary"
              onClick={() => setConfirming(false)}
              aria-label={`Keep permission: ${name}`}
              className="flex-1 py-2"
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              autoFocus
              disabled={busy}
              onClick={() => void confirmRemove()}
              aria-label={`Confirm revoking permission: ${name}`}
              className="flex-1 py-2"
            >
              {busy ? 'Revoking…' : 'Revoke'}
            </Button>
          </div>
        </div>
      )}

      {note && <FieldError as="p" className="mt-1 px-3">{note}</FieldError>}
    </div>
  );
}
