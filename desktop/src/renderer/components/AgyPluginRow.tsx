import { useCallback, useEffect, useState } from 'react';
import { Button, FieldError, SettingRow } from './ui';
import { noteAgyPluginHere } from '../state/agy-notice';
import type { AgyReporterResult, AgyReporterStatus } from '../../shared/agy-notice';

// YouCoded's optional plugin inside Antigravity, on the Antigravity settings card: is it there, put it back, remove it.

const DOES = 'It shows what sub-agents are doing and what web searches found.';
const WITHOUT = "Chats work without it. They just don't show sub-agent steps or web search results.";

const api = (): {
  pluginStatus: () => Promise<AgyReporterStatus | null>;
  installPlugin: () => Promise<AgyReporterResult>;
  removePlugin: () => Promise<AgyReporterResult>;
} | undefined => (window as any).claude?.antigravity;

/** Only a cause that is known is named; otherwise what was said to the app is shown as it is (docs/error-message-standards.md). */
function failed(result: AgyReporterResult | null, verb: 'add' | 'remove'): string | null {
  if (result?.ok) return null;
  if (result?.reason === 'old-antigravity') return 'This version of Antigravity is too old for the plugin. Update Antigravity, then try again.';
  return `The plugin couldn't be ${verb === 'add' ? 'added' : 'removed'}.${result?.detail ? ` ${result.detail}` : ''}`;
}

export function AgyPluginRow() {
  // undefined = asking; null = cannot say.
  const [plugin, setPlugin] = useState<AgyReporterStatus | null | undefined>(undefined);
  const [working, setWorking] = useState<'add' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    const said = await api()?.pluginStatus().catch(() => null /* benign: the row then says it couldn't check */) ?? null;
    setPlugin(said);
    if (said) noteAgyPluginHere(!said.notHere); // the words beside this row then match it
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (verb: 'add' | 'remove') => {
    setWorking(verb);
    setError(null);
    const result = await (verb === 'add' ? api()?.installPlugin() : api()?.removePlugin())?.catch(() => null /* benign: told on the row, by failed() */) ?? null;
    setError(failed(result, verb));
    await refresh();
    setWorking(null);
  };

  let title = 'Checking the YouCoded plugin…';
  let description: string | undefined;
  let button: { label: string; verb: 'add' | 'remove' } | null = null;
  if (working) title = working === 'add' ? 'Adding the YouCoded plugin…' : 'Removing the YouCoded plugin…';
  else if (plugin === null || plugin?.installed === null) title = "Couldn't check the YouCoded plugin";
  else if (plugin?.installed && plugin.enabled) {
    title = 'YouCoded plugin added';
    description = `${DOES} ${WITHOUT}`;
    button = { label: 'Remove', verb: 'remove' };
  } else if (plugin && !plugin.accepted) {
    title = 'YouCoded plugin not added yet';
    description = `It's added with your first Antigravity chat. ${DOES}`;
  } else if (plugin) {
    title = plugin.installed ? 'YouCoded plugin switched off' : 'YouCoded plugin not added';
    description = WITHOUT;
    button = { label: plugin.installed ? 'Switch on' : 'Add', verb: 'add' };
  }
  const press = button;
  if (plugin?.notHere) return null;
  return (
    <>
      <SettingRow
        variant="item" title={title} description={description}
        control={press ? <Button variant="secondary" size="sm" onClick={() => void run(press.verb)}>{press.label}</Button> : undefined}
      />
      {error && <FieldError as="p" size="2xs" className="mt-1">{error}</FieldError>}
    </>
  );
}
