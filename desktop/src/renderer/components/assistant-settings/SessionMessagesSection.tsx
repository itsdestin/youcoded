import React, { useEffect, useState } from 'react';
import { ErrorState, Select, SettingRow } from '../ui';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';

/**
 * Claude Code's `crossSessionInbound` setting (accept / hold / refuse, or unset = hold only
 * when permission settings differ), written to ~/.claude/settings.json through the app's
 * settings writer, so it applies to every Claude Code session here.
 */
const FIELD = 'crossSessionInbound';
const OPTIONS = [
  { value: 'default', label: 'Ask when their settings differ' },
  { value: 'hold', label: 'Always ask me' },
  { value: 'accept', label: 'Always deliver' },
  { value: 'refuse', label: 'Never accept' },
] as const;
type Choice = (typeof OPTIONS)[number]['value'];

function choiceOf(raw: unknown): Choice {
  return raw === 'hold' || raw === 'accept' || raw === 'refuse' ? raw : 'default';
}

export default function SessionMessagesSection() {
  const [value, setValue] = useState<Choice | null>(null);
  const [failed, setFailed] = useState<Choice | null>(null);

  useEffect(() => {
    let cancelled = false;
    const api = window.claude?.settings;
    if (!api) { setValue('default'); return undefined; }
    Promise.resolve(api.get(FIELD)).then((raw) => { if (!cancelled) setValue(choiceOf(raw)); }, () => { if (!cancelled) setValue('default'); });
    return () => { cancelled = true; };
  }, []);

  const save = (next: Choice) => {
    const previous = value;
    setValue(next);
    setFailed(null);
    const api = window.claude?.settings;
    // The default removes the field.
    Promise.resolve(api?.set(FIELD, next === 'default' ? null : next)).then((ok) => {
      if (ok === false) { setValue(previous); setFailed(next); }
    }, () => { setValue(previous); setFailed(next); });
  };

  // Below the text on phones: beside it the text gets a word or two per line.
  const narrow = useNarrowViewport();
  const picker = (
    <Select
      aria-label="Messages from your other sessions"
      className={narrow ? 'w-full mt-2' : 'w-60 shrink-0'}
      value={value ?? 'default'}
      disabled={value === null}
      onChange={(v) => save(v as Choice)}
      options={OPTIONS}
    />
  );
  const words = 'When one of your Claude Code sessions sends this one a message. Asking keeps a session that skips permissions from directing one that asks.';

  return (
    <section className="space-y-2">
      <SettingRow
        variant="item"
        title="Messages from your other sessions"
        description={words}
        control={narrow ? undefined : picker}
        below={narrow ? picker : undefined}
      />
      {/* The only causes: the settings file is locked or unwritable. */}
      {failed && <ErrorState message="Couldn't save this setting to Claude Code's settings file." onRetry={() => save(failed)} />}
    </section>
  );
}
