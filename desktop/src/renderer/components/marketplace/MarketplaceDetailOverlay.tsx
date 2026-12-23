// The Marketplace detail page for a skill-like item or a theme (integrations:
// IntegrationDetailOverlay.tsx). The shell and sections come from DetailPage.tsx.

import ReportItemButton from './ReportItemButton';
import { announce, announceFailed } from '../../utils/announce';
import { useUnsupportedOn } from './unsupported-plugins';
import { isOwnSkill } from './own-skill';
import { withStoreNames } from './store-names';
import { askToChangeSkill } from './ask-assistant';
import React, { useEffect, useState } from "react";
import { useMarketplace, installTrackingKey, type InstallOp } from "../../state/marketplace-context";
import { useMarketplaceStats } from "../../state/marketplace-stats-context";
import { useTheme } from "../../state/theme-context";
import type { SkillEntry, SkillComponents } from "../../../shared/types";
import { isBundledPlugin, BUNDLED_REASON } from "../../../shared/bundled-plugins";
import type { ThemeRegistryEntryWithStatus } from "../../../shared/theme-marketplace-types";
import LikeButton from "./LikeButton";
import ListButton from './ListButton';
import CreateOwnButton from './CreateOwnButton';
import { partRef } from '../../../shared/plugin-parts';
import { SourceBadge, ScanBadge, AuthorBadge } from "./TrustBadges";
import { CapabilityList } from "./CapabilityList";
import FeedbackSection from "./FeedbackSection";
import { CATALOG_TYPE_LABEL, isInstallableSource } from "../../../shared/catalog-types";
import FileViewerOverlay, { type FileViewerTarget } from "./FileViewerOverlay";
import UpdateButton from "./UpdateButton";
import { Button, Callout, CARD_LEVEL_1, CARD_LEVEL_2, Chip, ErrorState, LoadingState, Pill, SettingRow } from "../ui";
import MarkdownContent from "../MarkdownContent";
import { DetailActions, DetailIdentity, DetailPage, InstallFailed, type DetailSection } from "./DetailPage";
import { CountChip, ThumbsChip } from "./FactChips";
import { workbenchThemeLiked } from "../../workbench-mode";
import { Tooltip } from '../ui';
import { useOfflineInstall } from './InstallFavoriteCorner';
import { openUrl } from '../../open-url';
import { plainMessage } from '../../utils/ipc-error';
import { useDrawnSlot } from '../pages/sharing/share-drawing-tray';

export type DetailTarget =
  | { kind: "skill"; id: string }
  | { kind: "theme"; slug: string };

interface Props {
  target: DetailTarget;
  onClose(): void;
  // ShareSheet is owned by App.tsx so it layers above this popup.
  onOpenShareSheet?(skillId: string): void;
  onOpenThemeShare?(themeSlug: string): void;
  // Jump to another item's page; the screen owns the target.
  onNavigate?(target: DetailTarget): void;
  /** Photo-only: the shoot screen name (defaults by kind). */
  screen?: string;
}

export default function MarketplaceDetailOverlay({
  target, onClose, onOpenShareSheet, onOpenThemeShare, onNavigate, screen,
}: Props) {
  const mp = useMarketplace();
  const { theme: activeThemeSlug, setTheme } = useTheme();
  // Closing or moving on clears this item's failed-install reason (see recordInstallError).
  const trackingKey = target.kind === 'skill' ? installTrackingKey('skill', target.id) : installTrackingKey('theme', target.slug);
  const dismiss = mp.dismissInstallError;
  useEffect(() => () => dismiss(trackingKey), [dismiss, trackingKey]);
  // No useEscClose here: the Dialog inside DetailPage registers Escape.

  const busyOp = (key: string): InstallOp | null => (mp.installingIds.has(key) ? mp.installOps?.get(key) ?? 'install' : null);

  if (target.kind === "skill") {
    const entry = mp.skillEntries.find((e) => e.id === target.id)
      || withStoreNames(mp.installedSkills, mp.skillEntries).find((e) => e.id === target.id);
    if (!entry) return <NotFound what="plugin" onClose={onClose} />;
    // Match bare id or pluginName (see installedIds in MarketplaceScreen). A bundle member counts
    // as installed when its bundle is.
    const bundleId = entry.catalog?.partOf?.id;
    // A bundle installed in part holds only the parts it lists.
    const ref = partRef(entry);
    const bundleParts = bundleId ? mp.packages[bundleId]?.parts : undefined;
    const installed = mp.installedSkills.some(
      (e) => e.id === target.id || e.pluginName === target.id
        || (!!bundleId && (e.id === bundleId || e.pluginName === bundleId) && (!bundleParts || (!!ref && bundleParts.includes(ref)))),
    );
    // A bundle's members that have their own catalog row; else the file viewer.
    const member = (name: string): SkillEntry | null =>
      mp.skillEntries.find((e) => e.id === `${entry.id}/${name}`) ?? null;
    const favorited = mp.favorites.includes(target.id);
    // A part's install is tracked under its bundle. The key is shared with uninstall and update: only an INSTALL
    // failure feeds "Try again".
    const installFailure = [entry.id, bundleId].flatMap((id) => {
      const failure = id ? mp.installError.get(installTrackingKey('skill', id)) : undefined;
      // One part's failure belongs to that part's page only, not to its neighbours or the bundle.
      const elsewhere = failure?.part && failure.part !== '*' && failure.part !== ref;
      return id && failure?.op === 'install' && !elsewhere ? [{ id, ...failure }] : [];
    })[0];
    const busy = busyOp(installTrackingKey('skill', target.id)) ?? (bundleId ? busyOp(installTrackingKey('skill', bundleId)) : null);
    return (
      <SkillDetail
        entry={entry}
        screen={screen ?? 'marketplace/detail'}
        onClose={onClose}
        installed={installed}
        favorited={favorited}
        busy={busy}
        installError={installFailure ? installFailure.message : null}
        // WHY the recorded part: retrying a failed "Install just this" must never install the whole bundle.
        // benign: a failed install is kept in installError and shown on this page
        onRetryPart={installFailure?.part ? () => mp.installSkill(installFailure.id, installFailure.part).catch(() => undefined) : undefined}
        updateAvailable={!!mp.updateAvailable[target.id]}
        onNavigate={onNavigate}
        member={member}
        // With the bundle already in part, "all of it" means the rest of that bundle.
        // benign: a failed install is kept in installError and shown on this page
        onInstall={() => (bundleId && mp.packages[bundleId]?.parts ? mp.installSkill(bundleId, '*') : mp.installSkill(entry.id)).catch(() => undefined)}
        // benign: a failed install is kept in installError and shown on this page
        onInstallPart={ref && bundleId ? () => mp.installSkill(bundleId, ref).catch(() => undefined) : undefined}
        partial={!!mp.packages[entry.id]?.parts}
        // Something of it is listed under the skills button.
        inSkillsList={mp.installedSkills.some((e) => e.id === entry.id || e.pluginName === entry.id)}
        // benign: a failed install is kept in installError and shown on this page
        onInstallRest={() => mp.installSkill(entry.id, '*').catch(() => undefined)}
        // A part is removed with its bundle: there is no removing one alone.
        // WHY it closes: the page would be left saying the plugin was not listed. The page asks first.
        onUninstall={() => {
          const what = entry.catalog?.partOf?.displayName ?? entry.displayName;
          void mp.uninstallSkill(bundleId ?? entry.id).then(
            () => { announce(`Removed ${what}.`); onClose(); },
            (e) => announceFailed(`remove ${what}`, e),
          );
        }}
        onToggleFavorite={() => mp.setFavorite(entry.id, !favorited).catch((e) => announceFailed('change your favorites', e))}
        onShare={onOpenShareSheet ? () => onOpenShareSheet(entry.id) : undefined}
      />
    );
  }

  const entry = mp.themeEntries.find((e) => e.slug === target.slug);
  if (!entry) return <NotFound what="theme" onClose={onClose} />;
  const errEntry = mp.installError.get(installTrackingKey('theme', target.slug));
  const favorited = mp.themeFavorites.includes(target.slug);
  return (
    <ThemeDetail
      entry={entry}
      screen={screen ?? 'marketplace/theme-detail'}
      onClose={onClose}
      busy={busyOp(installTrackingKey('theme', target.slug))}
      installError={errEntry?.op === 'install' ? errEntry.message : null}
      updateAvailable={!!mp.updateAvailable[target.slug]}
      isActive={activeThemeSlug === target.slug}
      favorited={favorited}
      onInstall={() => mp.installTheme(entry.slug).catch(() => undefined)}
      onUninstall={() => mp.uninstallTheme(entry.slug).catch(() => undefined)}
      onApply={() => setTheme(entry.slug)}
      onToggleFavorite={() => mp.favoriteTheme(entry.slug, !favorited).catch((e) => announceFailed('change your favorites', e))}
      onShare={onOpenThemeShare ? () => onOpenThemeShare(entry.slug) : undefined}
    />
  );
}

// The ✕ is the way out. Not marked as a shoot screen.
function NotFound({ what, onClose }: { what: "plugin" | "theme"; onClose(): void }) {
  return (
    <DetailPage
      title={what === "theme" ? "Theme details" : "Plugin details"}
      onClose={onClose}
      identity={<div className={`${CARD_LEVEL_1} p-4 text-sm text-fg-2`}>This {what} is not in the Marketplace list right now.</div>}
      sections={[]}
    />
  );
}

export function StarIcon({ filled }: { filled: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth={filled ? 0 : 1.8} strokeLinejoin="round" aria-hidden>
      <path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
    </svg>
  );
}

export function ShareIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <line x1="8.6" y1="13.5" x2="15.4" y2="17.5" />
      <line x1="15.4" y1="6.5" x2="8.6" y2="10.5" />
    </svg>
  );
}

function QuickActions({ listKey, installed, favorited, onToggleFavorite, onShare, shareNeedsInstall, noShare }: {
  listKey: string;
  installed: boolean; favorited: boolean; onToggleFavorite(): void; onShare?(): void; shareNeedsInstall: boolean;
  /** A built-in theme has no link to share. */
  noShare?: boolean;
}) {
  const favTitle = !installed ? "Install to favorite" : favorited ? "Unfavorite" : "Favorite";
  const canShare = !!onShare && (installed || !shareNeedsInstall);
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        aria-label={favTitle}
        title={favTitle}
        aria-pressed={favorited}
        disabled={!installed}
        onClick={onToggleFavorite}
        className={favorited ? "text-accent" : ""}
      >
        <StarIcon filled={favorited} />
      </Button>
      <ListButton itemKey={listKey} />
      {!noShare && (
        <Button
          variant="ghost"
          size="icon"
          aria-label={canShare ? "Share link · QR" : "Install to share"}
          title={canShare ? "Share link · QR" : "Install to share"}
          disabled={!canShare}
          onClick={onShare}
        >
          <ShareIcon />
        </Button>
      )}
    </>
  );
}

/** The in-app red confirm (ConnectionsSection.tsx), in place of the page's buttons. */
function RemoveConfirm({ message, label, onCancel, onConfirm }: { message: string; label: string; onCancel(): void; onConfirm(): void }) {
  return (
    <div className={`${CARD_LEVEL_2} space-y-2 rounded-lg p-3`}>
      <p className="text-2xs text-fg-dim leading-relaxed">{message}</p>
      <div className="flex gap-2">
        <Button variant="secondary" onClick={onCancel} className="flex-1">Cancel</Button>
        <Button variant="danger" onClick={onConfirm} className="flex-1">{label}</Button>
      </div>
    </div>
  );
}

const BUSY_LABEL: Record<InstallOp, string> = { install: 'Installing…', uninstall: 'Uninstalling…', update: 'Updating…' };

function InstallingButton({ op }: { op: InstallOp }) {
  return (
    <Button size="lg" disabled className="cursor-wait">
      <span className="inline-block w-3 h-3 border-2 border-on-accent border-t-transparent rounded-full animate-spin" aria-hidden />
      {BUSY_LABEL[op]}
    </Button>
  );
}

function SkillDetail({
  entry, screen, onClose, installed, favorited, busy, installError, updateAvailable,
  onInstall, onUninstall, onToggleFavorite, onShare, onNavigate, member,
  onInstallPart, partial, onInstallRest, onRetryPart, inSkillsList,
}: {
  inSkillsList: boolean;
  // Set on a part that can be installed without the rest of its bundle.
  onInstallPart?(): void;
  // Only some of this bundle is installed.
  partial?: boolean;
  onInstallRest?(): void;
  // Set when the failed install asked for only some of a bundle.
  onRetryPart?(): void;
  entry: SkillEntry;
  screen: string;
  onClose(): void;
  installed: boolean;
  favorited: boolean;
  busy: InstallOp | null;
  installError: string | null;
  updateAvailable: boolean;
  onInstall(): void;
  onUninstall(): void;
  onToggleFavorite(): void;
  onShare?(): void;
  onNavigate?(target: DetailTarget): void;
  member(name: string): SkillEntry | null;
}) {
  // Reads the local install first, the remote raw URL as fallback.
  const [fileTarget, setFileTarget] = useState<FileViewerTarget | null>(null);
  const pagePart = useDrawnSlot('plugin-page');
  const offlineInstall = useOfflineInstall();
  // Held by id: a link on the page can move to another item while the question is up.
  const [asked, setAsked] = useState<string | null>(null);
  const confirming = asked === entry.id;
  const setConfirming = (on: boolean) => setAsked(on ? entry.id : null);
  // Their own skill is not a listing: nothing to vote on, comment on, share or copy.
  const own = isOwnSkill(entry);
  const unsupportedOn = useUnsupportedOn(entry);
  const marketStats = useMarketplaceStats().plugins[entry.id];
  const stats = own ? undefined : marketStats;
  const catalog = entry.catalog;
  const typeLabel = catalog ? CATALOG_TYPE_LABEL[catalog.itemType].one : own ? "Skill" : "Plugin";
  const kindWord = typeLabel.toLowerCase();
  const installable = isInstallableSource(entry);
  const bundled = isBundledPlugin(entry.id);

  // Checked AFTER `installed`: an installed entry has no sourceType and must keep Uninstall.
  let actions: React.ReactNode = null;
  // A turned-off plugin: the notice replaces the buttons; Remove is the only action.
  const turnedOff = installed && !!entry.blocked;
  if (confirming && installed) {
    const what = catalog?.partOf?.displayName ?? entry.displayName;
    actions = (
      <RemoveConfirm
        message={own
          ? `Remove "${what}"? You made this one.${entry.skillDir ? ' Its folder moves to the trash.' : ''}`
          : turnedOff ? `Remove "${what}"?` : `Uninstall "${what}"? You can install it again from the Marketplace.`}
        label={own || turnedOff ? 'Remove' : 'Uninstall'}
        onCancel={() => setConfirming(false)}
        onConfirm={() => { setConfirming(false); onUninstall(); }}
      />
    );
  } else if (turnedOff) {
    actions = (
      <Callout tone="danger" actions={<Button size="sm" onClick={() => setConfirming(true)}>Remove</Button>}>
        YouCoded turned this plugin off because it was found to be unsafe. Your settings for it are kept.
      </Callout>
    );
  } else if (busy && (busy !== 'update' || !installed)) {
    // WHY an installed item keeps its buttons on update: the Update button shows its own progress and
    // holds the question it may ask and its error; swapping the buttons out threw both away.
    // A part not installed yet has none, so it waits for its bundle's update like anything else.
    actions = <DetailActions><InstallingButton op={busy} /></DetailActions>;
  } else if (installed) {
    actions = (
      <DetailActions>
        {/* Bundled plugins cannot be uninstalled (the IPC handler rejects it too). */}
        <Button variant="secondary" size="lg" onClick={() => setConfirming(true)} disabled={bundled || busy === 'update'} title={bundled ? BUNDLED_REASON : undefined}>
          {catalog?.partOf ? `Uninstall ${catalog.partOf.displayName}` : own ? 'Remove' : 'Uninstall'}
        </Button>
        {!own && !partial && !bundled && !catalog?.partOf && <CreateOwnButton id={entry.id} name={entry.displayName} disabled={busy === 'update'} />}
        {partial && onInstallRest && !installError && <Button size="lg" variant={updateAvailable ? 'secondary' : 'primary'} onClick={onInstallRest} {...offlineInstall} disabled={busy === 'update' || offlineInstall.disabled}>Install the rest</Button>}
        {updateAvailable && <UpdateButton id={entry.id} kind="skill" variant="button" primary block />}
      </DetailActions>
    );
  } else if (!installable) {
    // Rows the installer cannot take never get an Install button.
    actions = (
      <DetailActions>
        <Button
          variant="secondary"
          size="lg"
          onClick={() => entry.repoUrl && openUrl(entry.repoUrl)}
          disabled={!entry.repoUrl}
          title={entry.repoUrl ? undefined : 'This listing doesn’t say where its code is kept.'}
        >
          Open source
        </Button>
      </DetailActions>
    );
  } else if (unsupportedOn) {
    actions = <Callout tone="info">Only works on {unsupportedOn}.</Callout>;
  } else if (!installError) {
    actions = (
      <DetailActions>
        {onInstallPart && <Button size="lg" onClick={onInstallPart} {...offlineInstall}>Install just this</Button>}
        <Button size="lg" variant={onInstallPart ? 'secondary' : 'primary'} onClick={onInstall} {...offlineInstall}>{onInstallPart ? 'Install all of it' : 'Install'}</Button>
      </DetailActions>
    );
  }

  const identity = (
    <DetailIdentity
      name={entry.displayName}
      status={turnedOff ? <Pill tone="danger">Turned off</Pill> : installed ? <Pill tone="ok">Installed</Pill> : undefined}
      quickActions={
        // Favourite drives the drawer's starred list and sharing needs local files: installed only.
        <>
          <QuickActions listKey={entry.id} installed={installed} favorited={favorited} onToggleFavorite={onToggleFavorite} onShare={onShare} shareNeedsInstall noShare={own} />
          {/* Only for what the marketplace lists. */}
          {catalog && <ReportItemButton kind="plugin" itemId={entry.id} name={entry.displayName} author={entry.author} onHidden={onClose} />}
        </>
      }
      chips={
        <>
          {own && <Chip>Made by you</Chip>}
          {catalog && <ScanBadge scan={catalog.scan} />}
          {catalog && <SourceBadge origin={catalog.origin} />}
          {entry.author && <AuthorBadge author={entry.author} />}
          {!!stats?.installs && <CountChip n={stats.installs} word="install" />}
          {stats && <ThumbsChip up={stats.thumbs_up} down={stats.thumbs_down} />}
        </>
      }
      description={entry.tagline}
      actions={actions}
    >
      {catalog?.partOf && (
        <SettingRow
          variant="item"
          title={`Part of ${catalog.partOf.displayName}`}
          description={onInstallPart ? 'Open its page' : `Installs with ${catalog.partOf.displayName} — open its page`}
          onClick={onNavigate ? () => onNavigate({ kind: "skill", id: catalog.partOf!.id }) : undefined}
        />
      )}
      {/* Say why there is no Install button. */}
      {!installed && !installable && (
        <Callout tone="info">
          This {kindWord} isn't installable from here yet. “What this can do” shows how it runs
          (as a downloaded program or an online service); add it from its maker’s page.
        </Callout>
      )}
      {/* A bundle installed in part is "installed", yet its "Install the rest" can fail too. */}
      {(partial || (!installed && installable)) && !busy && installError && <InstallFailed name={entry.displayName} message={installError} onRetry={onRetryPart ?? onInstall} />}
      {installed && !turnedOff && !own && inSkillsList && <p className="text-xs text-fg-muted">To use it, press Browse skills beside the message box.</p>}
      {installed && bundled && <p className="text-xs text-fg-muted">{BUNDLED_REASON}</p>}
    </DetailIdentity>
  );

  const sections: DetailSection[] = [];
  // Before the description, open in every layout: read what it can do, then decide.
  if (catalog) sections.push({ id: "can-do", label: "What this can do", node: <CapabilityList catalog={catalog} />, side: true });
  // Photo-only build: a drawn "Includes a page" card, first so it is seen. Always null in the real app.
  if (pagePart) sections.push({ id: "includes-page", label: "Includes a page", node: pagePart });
  // Their own skill: what it says, not a store description.
  sections.push(own ? {
    id: "about",
    label: "Instructions",
    node: <OwnInstructions entry={entry} onChange={() => { onClose(); askToChangeSkill(entry); }} />,
  } : {
    id: "about",
    label: "About",
    node: (
      <div className="space-y-3">
        {entry.longDescription ? (
          <div className="text-sm text-fg-2"><MarkdownContent content={entry.longDescription} /></div>
        ) : (
          <p className="text-sm text-fg-2">{entry.description}</p>
        )}
        <TopicChips entry={entry} />
      </div>
    ),
  });
  if (hasComponents(entry.components)) {
    sections.push({
      id: "inside",
      label: "What's inside",
      node: (
        <ComponentsList
          components={entry.components!}
          member={member}
          onOpen={(kind, name) => {
            const m = member(name);
            if (m && onNavigate) { onNavigate({ kind: "skill", id: m.id }); return; }
            setFileTarget({ pluginId: entry.id, pluginName: entry.displayName, kind, name });
          }}
        />
      ),
    });
  }
  if (!own) {
    sections.push({ id: "feedback", label: "Feedback", node: <FeedbackSection pluginId={entry.id} installed={installed} part="votes" /> });
    sections.push({ id: "comments", label: "Comments", node: <FeedbackSection pluginId={entry.id} installed={installed} part="comments" /> });
  }
  if (entry.repoUrl || catalog) {
    sections.push({ id: "source", label: "Source", side: true, node: <SourceRows entry={entry} /> });
  }

  return (
    <>
      <DetailPage
        title={`${typeLabel} details`}
        screen={screen}
        onClose={onClose}
        identity={identity}
        sections={sections}
      />
      {fileTarget && <FileViewerOverlay target={fileTarget} onClose={() => setFileTarget(null)} />}
    </>
  );
}

function OwnInstructions({ entry, onChange }: { entry: SkillEntry; onChange(): void }) {
  // A saved prompt has no file: its prompt IS the instructions.
  const fromPrompt = !entry.skillDir && !entry.prompt?.startsWith('/') ? entry.prompt : undefined;
  const [text, setText] = useState<string | null>(fromPrompt ?? null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (fromPrompt !== undefined) return;
    let cancelled = false;
    setError(null);
    const read = window.claude?.marketplace?.readComponent;
    if (!read) { setError('Files can’t be viewed on this device.'); return; }
    // An empty plugin asks for the person's own skill folder.
    read({ pluginId: '', kind: 'skill', name: entry.id }).then(
      (res: any) => {
        if (cancelled) return;
        if (typeof res?.content === 'string') setText(res.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, ''));
        else setError(res?.error || 'The file came back empty.');
      },
      (e: unknown) => {
        if (cancelled) return;
        // A browser is not sent files: no retry would ever work there.
        if (String(e).includes('remote-unsupported')) setText('You can read what it says in the app on your computer.');
        else setError(plainMessage(e, 'The file could not be read.'));
      },
    );
    return () => { cancelled = true; };
  }, [entry.id, fromPrompt, attempt]);
  return (
    <div className="space-y-3">
      {entry.description && <p className="text-sm text-fg-2">{entry.description}</p>}
      <Button variant="secondary" size="sm" onClick={onChange}>Ask the assistant to change it</Button>
      {error ? <ErrorState variant="inline" message="Couldn’t read this skill." details={error} onRetry={() => setAttempt((n) => n + 1)} />
        : text === null ? <LoadingState what="instructions" />
        : <div className="text-sm text-fg-2"><MarkdownContent content={text} /></div>}
    </div>
  );
}

function TopicChips({ entry }: { entry: SkillEntry }) {
  const tags = entry.tags || [];
  const lifeAreas = entry.lifeArea || [];
  if (!tags.length && !lifeAreas.length && !entry.audience) return null;
  return (
    <div className="flex flex-wrap gap-1.5 items-center">
      {tags.map((t) => <Chip key={`tag-${t}`}>#{t}</Chip>)}
      {lifeAreas.map((a) => <Chip key={`area-${a}`}>{a.charAt(0).toUpperCase() + a.slice(1)}</Chip>)}
      {entry.audience && <Chip>{entry.audience === "developer" ? "For developers" : "For everyone"}</Chip>}
    </div>
  );
}

type OpenableKind = "skill" | "command" | "agent";

function hasComponents(c: SkillComponents | null | undefined): boolean {
  // null = extraction failed, undefined = an old cache: hide both. Empty object = has nothing.
  if (!c) return false;
  return !!(c.skills.length || c.commands.length || c.agents.length || c.hooks.length
    || c.hasHooksManifest || c.mcpServers.length || c.hasMcpConfig);
}

function ComponentsList({ components, member, onOpen }: {
  components: SkillComponents;
  member(name: string): SkillEntry | null;
  onOpen(kind: OpenableKind, name: string): void;
}) {
  const groups: Array<{ label: string; kind: OpenableKind; items: string[] }> = ([
    { label: "Skills", kind: "skill" as const, items: components.skills },
    { label: "Commands", kind: "command" as const, items: components.commands },
    { label: "Specialists", kind: "agent" as const, items: components.agents },
  ]).filter((g) => g.items.length > 0);
  const plain: Array<[string, string]> = [];
  if (components.hooks.length) plain.push(["Automatic actions", components.hooks.join(", ")]);
  else if (components.hasHooksManifest) plain.push(["Automatic actions", "Listed in its automatic-actions file"]);
  if (components.mcpServers.length) plain.push(["Connections", components.mcpServers.join(", ")]);
  else if (components.hasMcpConfig) plain.push(["Connections", "Set up by its connections file"]);

  return (
    <div className="space-y-3">
      {groups.map((g) => (
        <div key={g.label}>
          <div className="text-xs font-medium text-fg-2 mb-2">
            {g.label} <span className="text-3xs text-fg-muted font-normal ml-0.5">{g.items.length}</span>
          </div>
          <div className="space-y-2">
            {g.items.map((name) => {
              const m = member(name);
              return (
                <SettingRow
                  key={name}
                  variant="item"
                  title={m?.displayName ?? name}
                  description={m?.description}
                  onClick={() => onOpen(g.kind, name)}
                />
              );
            })}
          </div>
        </div>
      ))}
      {plain.map(([label, text]) => (
        <SettingRow key={label} variant="item" title={label} description={text} />
      ))}
    </div>
  );
}

/** Source, licence and checked version: what a mirrored listing owes its author and user. */
function SourceRows({ entry }: { entry: SkillEntry }) {
  const catalog = entry.catalog;
  return (
    <div className="space-y-2">
      {entry.repoUrl && (
        <SettingRow
          variant="item"
          title="Source code"
          description={entry.repoUrl.replace(/^https?:\/\//, "")}
          // A long URL has no spaces to wrap at.
          descriptionClassName="text-fg-muted break-all"
          control={<Button variant="secondary" size="sm" onClick={() => entry.repoUrl && openUrl(entry.repoUrl)}>Open</Button>}
        />
      )}
      {catalog && <SettingRow variant="item" title="Licence" value={catalog.license ?? "Not stated"} />}
      {catalog?.sourceCommit && (
        <SettingRow
          variant="item"
          title="Checked version"
          description="You get exactly the version of the files we checked."
          value={catalog.sourceCommit}
        />
      )}
    </div>
  );
}

function ThemeDetail({
  entry, screen, onClose, busy, installError, updateAvailable, isActive, favorited,
  onInstall, onUninstall, onApply, onToggleFavorite, onShare,
}: {
  entry: ThemeRegistryEntryWithStatus;
  screen: string;
  onClose(): void;
  busy: InstallOp | null;
  installError: string | null;
  updateAvailable: boolean;
  isActive: boolean;
  favorited: boolean;
  onInstall(): void;
  onUninstall(): void;
  onApply(): void;
  onToggleFavorite(): void;
  onShare?(): void;
}) {
  const themeStats = useMarketplaceStats().themes[entry.slug];
  const offlineInstall = useOfflineInstall();
  const likes = themeStats?.likes ?? 0;
  const installed = !!entry.installed;
  // Seeded from stats, then updated by the heart (optimistically).
  const [likeCount, setLikeCount] = useState(likes);
  useEffect(() => { setLikeCount(likes); }, [likes]);

  const [asked, setAsked] = useState<string | null>(null);
  const confirming = asked === entry.slug;
  const setConfirming = (on: boolean) => setAsked(on ? entry.slug : null);
  // A locally built theme has no marketplace copy: deleting is permanent.
  const confirmCopy = entry.isLocal
      ? `Permanently delete "${entry.name}"? This theme was built locally — there's no marketplace copy, so the files will be removed forever and can't be recovered.`
      : `Uninstall "${entry.name}"? You can reinstall it later from the marketplace.`;

  // A built-in theme: only Apply.
  const builtin = !!entry.isBuiltin;
  let actions: React.ReactNode = null;
  if (builtin) {
    if (!isActive) actions = <DetailActions><Button size="lg" onClick={onApply}>Apply theme</Button></DetailActions>;
  } else if (busy && busy !== 'update') {
    actions = <DetailActions><InstallingButton op={busy} /></DetailActions>;
  } else if (!installed) {
    if (!installError) actions = <DetailActions><Button size="lg" onClick={onInstall} {...offlineInstall}>Install</Button></DetailActions>;
  } else if (confirming) {
    actions = <RemoveConfirm message={confirmCopy} label={entry.isLocal ? 'Delete' : 'Uninstall'} onCancel={() => setConfirming(false)} onConfirm={() => { setConfirming(false); onUninstall(); }} />;
  } else {
    // installTheme overwrites an installed slug in place, so it is also the update.
    actions = (
      <DetailActions>
        <Button variant="secondary" size="lg" onClick={() => setConfirming(true)} disabled={busy === 'update'}>Uninstall</Button>
        {updateAvailable && <UpdateButton id={entry.slug} kind="theme" variant="button" primary={isActive} block />}
        {!isActive && <Button size="lg" onClick={onApply}>Apply theme</Button>}
      </DetailActions>
    );
  }

  const chips = (
    <>
      {entry.author && <AuthorBadge author={entry.author} />}
      {!!themeStats?.installs && <CountChip n={themeStats.installs} word="download" />}
      {likeCount > 0 && <CountChip n={likeCount} word="like" />}
    </>
  );

  const identity = (
    <DetailIdentity
      name={entry.name}
      // No "Installed" pill on themes (the buttons say it); the theme in use shows "In use".
      status={isActive ? <Pill tone="ok">In use</Pill> : undefined}
      quickActions={
        <>
          {!builtin && <LikeButton themeId={entry.slug} initialCount={likes} initialLiked={workbenchThemeLiked()} onCountChange={setLikeCount} />}
          {/* Local favourite (Appearance panel), distinct from the public like. */}
          <QuickActions listKey={`theme:${entry.slug}`} installed={installed} favorited={favorited} onToggleFavorite={onToggleFavorite} onShare={onShare} shareNeedsInstall={false} noShare={builtin} />
          {!builtin && <ReportItemButton kind="theme" itemId={entry.slug} name={entry.name} author={entry.author} onHidden={onClose} />}
        </>
      }
      quickActionsOnTitle
      chips={chips}
      description={entry.description}
      actions={actions}
    >
      {!installed && !busy && installError && <InstallFailed name={entry.name} message={installError} onRetry={onInstall} />}
      {builtin && <p className="text-xs text-fg-muted">Built into YouCoded, so it's always here.</p>}
    </DetailIdentity>
  );

  const picture = entry.preview
    ? <img src={entry.preview} alt={`${entry.name} preview`} loading="lazy" className="w-full rounded-md border border-edge-card" />
    : null;
  const swatches = entry.previewTokens ? (
    <div className="flex gap-2 flex-wrap" aria-label="Theme colours">
      {Object.entries(entry.previewTokens).map(([name, color]) => (
        <Tooltip key={name} text={name}>
          <span className="inline-block w-8 h-8 rounded-md border border-edge-card" style={{ background: color as string }} />
        </Tooltip>
      ))}
    </div>
  ) : null;

  const sections: DetailSection[] = [];
  if (picture) sections.push({ id: "preview", label: "", node: picture });
  if (swatches) sections.push({ id: "colours", label: "Colours", side: true, node: swatches });

  return (
    <DetailPage
      title="Theme details"
      screen={screen}
      onClose={onClose}
      identity={identity}
      sections={sections}
      identitySide
    />
  );
}
