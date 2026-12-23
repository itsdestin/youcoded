import React, { useCallback, useEffect, useState } from 'react';
import { Button, Dialog } from './ui';
import { noteAgyPluginHere } from '../state/agy-notice';
import { useScreenOpen } from '../shoot-mode';
import { AGY_PLUGIN_OLDEST, type AgyReporterResult, type AgyReporterStatus } from '../../shared/agy-notice';
import { AGY_UPDATE_HELP_PAGE } from '../hooks/useAgyInstall';

// YouCoded's optional plugin inside Antigravity: one more header button on the Antigravity card.

const DOES = 'It shows what specialists are doing and what web searches found.';
const WITHOUT = "Chats work without it. They just don't show specialists' steps or web search results.";

const api = (): {
  pluginStatus: () => Promise<AgyReporterStatus | null>;
  installPlugin: () => Promise<AgyReporterResult>;
  removePlugin: () => Promise<AgyReporterResult>;
} | undefined => window.claude?.antigravity;

/** Name only a known cause. */
function failed(result: AgyReporterResult | null, verb: 'add' | 'remove'): string | null {
  if (result?.ok) return null;
  if (result?.reason === 'old-antigravity') return 'This version of Antigravity is too old for the plugin. Update Antigravity, then try again.';
  return `The plugin couldn't be ${verb === 'add' ? 'added' : 'removed'}.${result?.detail ? ` ${result.detail}` : ''}`;
}

export interface AgyPlugin {
  button: React.ReactNode;
  dialog: React.ReactNode;
  info: string[];
  error: string | null;
}

export function useAgyPlugin(shown: boolean): AgyPlugin {
  const [plugin, setPlugin] = useState<AgyReporterStatus | null | undefined>(undefined);
  const [working, setWorking] = useState<'add' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const refresh = useCallback(async () => {
    const said = await api()?.pluginStatus().catch(() => null /* benign: the (i) then says it couldn't check */) ?? null;
    setPlugin(said);
    if (said) noteAgyPluginHere(!said.notHere); // the notice's words then match it
  }, []);
  useEffect(() => { if (shown) void refresh(); }, [shown, refresh]);
  useScreenOpen('settings/assistant/cloud/antigravity/remove-plugin', () => setAsking(true)); // photo-only build

  const run = async (verb: 'add' | 'remove') => {
    setAsking(false);
    setWorking(verb);
    setError(null);
    const result = await (verb === 'add' ? api()?.installPlugin() : api()?.removePlugin())?.catch(() => null /* benign: told on the card, by failed() */) ?? null;
    setError(failed(result, verb));
    await refresh();
    setWorking(null);
  };

  if (!shown || plugin === undefined || plugin?.notHere) return { button: null, dialog: null, info: [], error: null };

  // The button names what pressing it does.
  let state: string;
  let press: { label: string; verb: 'add' | 'remove' | 'page' } | null = null;
  if (plugin === null || plugin.installed === null) state = "Couldn't check the YouCoded plugin.";
  else if (plugin.installed && plugin.enabled) { state = 'The YouCoded plugin is added.'; press = { label: 'Remove plugin', verb: 'remove' }; }
  else if (plugin.oldAntigravity) {
    // Google's installer leaves an existing agy alone and there is no `update` command, so point to its self-updater, or
    // name the switch that turned it off.
    const how = plugin.updatesOff ? "Antigravity's updates are switched off on this computer (AGY_CLI_DISABLE_AUTO_UPDATE)." : 'Antigravity normally updates itself while it runs.';
    state = `Antigravity needs updating for the YouCoded plugin. This is version ${plugin.oldAntigravity}; the plugin needs ${AGY_PLUGIN_OLDEST} or newer. ${how}`;
    press = { label: 'Update help', verb: 'page' };
  } else if (!plugin.accepted) state = "The YouCoded plugin isn't added yet. It's added with your first Antigravity chat.";
  else if (plugin.installed) { state = 'The YouCoded plugin is switched off in Antigravity.'; press = { label: 'Switch plugin on', verb: 'add' }; }
  else { state = "The YouCoded plugin isn't added."; press = { label: 'Add plugin', verb: 'add' }; }

  const button = working
    ? <Button variant="secondary" size="sm" disabled>{working === 'add' ? 'Adding plugin…' : 'Removing plugin…'}</Button>
    : press && (
      <Button variant="secondary" size="sm" onClick={() => { if (press.verb === 'page') void window.claude.shell.openExternal(AGY_UPDATE_HELP_PAGE); else if (press.verb === 'remove') setAsking(true); else void run('add'); }}>{press.label}</Button>
    );
  const dialog = (
    <Dialog open={asking} onClose={() => setAsking(false)} title="Remove the YouCoded plugin" size="prompt" screen="settings/assistant/cloud/antigravity/remove-plugin">
      <div className="space-y-3 text-xs text-fg leading-relaxed">
        <p>{DOES} {WITHOUT}</p>
        <div className="flex justify-end gap-2 pt-1">
          <Button variant="secondary" onClick={() => setAsking(false)}>Cancel</Button>
          <Button onClick={() => void run('remove')}>Remove</Button>
        </div>
      </div>
    </Dialog>
  );
  return { button, dialog, info: [`YouCoded's plugin for Antigravity: ${DOES} ${WITHOUT}`, state], error };
}
