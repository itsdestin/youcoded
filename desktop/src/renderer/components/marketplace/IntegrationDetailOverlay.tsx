// The integration detail page, on the same shell as the others (DetailPage.tsx). Only what an
// integration DOES differs: Install / Connect / Uninstall and the "finish setup" command.
import { isRemoteMode } from '../../platform';
import React, { useState } from "react";
import type { IntegrationEntry, IntegrationState } from "../../../shared/types";
import { platformListDisplay } from "../../../shared/platform-display";
import { Button, Callout, Chip, Pill, SettingRow } from "../ui";
import type { PillTone } from "../ui/Pill";
import { DetailActions, DetailIdentity, DetailPage, InstallFailed, type DetailSection } from "./DetailPage";
import { useOfflineInstall } from './InstallFavoriteCorner';
import { copyText } from '../context-menu/clipboard';
import { announceFailed } from '../../utils/announce';

export type IntegrationCardItem = IntegrationEntry & { state: IntegrationState };

export type IntegrationStatus = { text: string; tone: 'ok' | 'warn' | 'err' | 'neutral' | 'locked' };

// Pill, not STATUS_TONE_CLASS: coloured words fail on pale themes.
const PILL_TONE: Record<IntegrationStatus['tone'], PillTone> = {
  ok: 'ok', warn: 'warning', err: 'danger', neutral: 'neutral', locked: 'neutral',
};

export function IntegrationDetailOverlay({
  item, onClose, onInstall, onConnect, onUninstall,
  statusBadge, iconUrl, platformBlocked, platformBlockedName,
  setupHint, onDismissSetupHint, onOpenSetupSession,
}: {
  item: IntegrationCardItem;
  onClose(): void;
  onInstall(): void | Promise<void>;
  onConnect(): void | Promise<void>;
  onUninstall(): void | Promise<void>;
  statusBadge: IntegrationStatus;
  iconUrl?: string;
  platformBlocked: boolean;
  platformBlockedName: string | null;  // e.g. "macOS"; null = not blocked
  // Shown when the integration has a postInstallCommand.
  setupHint: { displayName: string; command: string } | null;
  onDismissSetupHint(): void;
  onOpenSetupSession(): void;
}) {
  // Precedence: platform-blocked > planned > deprecated > install-error > install state. The
  // first three get no button: the status pill says it.
  const s = item.state;
  const offlineInstall = useOfflineInstall();
  const blocked = platformBlocked && !!platformBlockedName;
  const unavailable = blocked || item.status !== 'available';
  let actions: React.ReactNode = null;
  if (!unavailable) {
    if (!s.installed) {
      // While failed, the notice below carries Try again.
      if (!s.error) actions = <DetailActions><Button size="lg" onClick={() => { void onInstall(); }} {...offlineInstall}>Install</Button></DetailActions>;
    } else if (!s.connected) {
      actions = (
        <DetailActions>
          <Button variant="secondary" size="lg" onClick={() => { void onUninstall(); }}>Uninstall</Button>
          <Button size="lg" onClick={() => { void onConnect(); }}>Connect</Button>
        </DetailActions>
      );
    } else {
      actions = <DetailActions><Button variant="secondary" size="lg" onClick={() => { void onUninstall(); }}>Uninstall</Button></DetailActions>;
    }
  }

  // The integration's own icon wins over the letter.
  const icon = (
    <div
      className="w-10 h-10 rounded-lg shrink-0 overflow-hidden bg-inset flex items-center justify-center text-on-accent text-lg font-semibold"
      style={iconUrl ? undefined : { background: item.accentColor || 'var(--accent)' }}
      aria-hidden
    >
      {iconUrl ? <img src={iconUrl} alt="" className="w-full h-full object-contain" /> : item.displayName.slice(0, 1)}
    </div>
  );

  const identity = (
    <DetailIdentity
      icon={icon}
      name={item.displayName}
      iconLayout="row"
      status={<Pill tone={PILL_TONE[statusBadge.tone]}>{statusBadge.text}</Pill>}
      description={item.tagline}
      actions={actions}
    >
      {/* The installer only records errors from install(), so the action is install again. */}
      {s.error && !s.installed && !unavailable && <InstallFailed name={item.displayName} message={s.error} onRetry={() => { void onInstall(); }} />}
      {s.error && (s.installed || unavailable) && <Callout tone="danger">{s.error}</Callout>}
      {setupHint && (
        <SetupHint command={setupHint.command} onDismiss={onDismissSetupHint} onOpenSetupSession={onOpenSetupSession} />
      )}
    </DetailIdentity>
  );

  const sections: DetailSection[] = [];
  const tags = item.tags || [];
  const areas = item.lifeArea || [];
  if (item.longDescription || tags.length || areas.length) {
    sections.push({
      id: 'about',
      label: 'About',
      node: (
        <div className="space-y-3">
          {item.longDescription && <p className="text-sm text-fg-2 whitespace-pre-wrap">{item.longDescription}</p>}
          {(tags.length > 0 || areas.length > 0) && (
            <div className="flex flex-wrap gap-1.5 items-center">
              {tags.map((t) => <Chip key={`tag-${t}`}>#{t}</Chip>)}
              {areas.map((a) => <Chip key={`area-${a}`}>{a.charAt(0).toUpperCase() + a.slice(1)}</Chip>)}
            </div>
          )}
        </div>
      ),
    });
  }
  const setup = setupFacts(item);
  if (setup.length) {
    sections.push({
      id: 'setup',
      label: 'Setup',
      side: true,
      node: (
        <div className="space-y-2">
          {setup.map((f) => <SettingRow key={f.title} variant="item" title={f.title} description={f.detail} />)}
        </div>
      ),
    });
  }

  return (
    <DetailPage
      title="Integration details"
      screen="marketplace/integration-detail"
      onClose={onClose}
      identity={identity}
      sections={sections}
    />
  );
}

function setupFacts(entry: IntegrationCardItem): Array<{ title: string; detail?: string }> {
  const out: Array<{ title: string; detail?: string }> = [];
  if (entry.setup.type === 'api-key' && entry.setup.keyName) out.push({ title: 'Needs an API key', detail: entry.setup.keyName });
  const provider = entry.setup.oauthProvider;
  // The registry writes the company in lower case.
  if (entry.setup.requiresOAuth) out.push({ title: `Signs in with ${provider ? provider[0].toUpperCase() + provider.slice(1) : 'your account'}` });
  if (entry.platforms && entry.platforms.length > 0) out.push({ title: `Works on ${platformListDisplay(entry.platforms)}` });
  if (entry.setup.postInstallCommand) out.push({ title: 'Finishes setup in a chat', detail: `Runs ${entry.setup.postInstallCommand}` });
  return out;
}

// The command the user must run, with Copy and a shortcut to a new "Set up <X>" chat that has it waiting
// in the message box (typing it into a starting terminal raced the CLI's boot).
function SetupHint({ command, onDismiss, onOpenSetupSession }: {
  command: string;
  onDismiss(): void;
  onOpenSetupSession(): void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void copyText(command).then((ok) => {
      if (!ok) { announceFailed('copy'); return; }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <Callout
      tone="info"
      title="Installed — one step left"
      actionsPlacement="below"
      actions={
        <>
          <Button variant="secondary" size="sm" onClick={onDismiss}>Dismiss</Button>
          <Button variant="secondary" size="sm" onClick={copy}>{copied ? 'Copied' : 'Copy'}</Button>
          <Button size="sm" onClick={onOpenSetupSession}>Open new setup session</Button>
        </>
      }
    >
      To finish setup, run <code className="px-1 py-0.5 rounded bg-inset text-fg font-mono">{command}</code> in any chat.
      {isRemoteMode() && ' If it asks you to sign in, that page opens on your computer.'}
    </Callout>
  );
}
