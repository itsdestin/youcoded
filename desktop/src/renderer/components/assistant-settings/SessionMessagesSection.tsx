import React, { useEffect, useState } from 'react';
import { ErrorState, Select, SettingRow } from '../ui';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';

/**
 * Messages from your other sessions (Destin, 2026-12-08, deck cc-workflows-messaging A-9 / C-9: "Ask, with a setting").
 *
 * WHY: Claude Code's `crossSessionInbound` setting decides what happens when one of your Claude Code sessions sends this one
 * a message, and it could only be changed from Claude Code's own terminal settings. Its three values plus "not set" are the
 * four choices; "not set" is Claude Code's own default (hold only when the two sessions' permission settings differ), kept
 * unless the person picks another (C-9). Written to ~/.claude/settings.json through the app's one settings writer
 * (main/claude-settings.ts, the `settings` bridge), so it applies to every Claude Code session on this computer.
 * Values measured on Claude Code 2.1.339: "accept", "hold", "refuse" (docs/cc-dependencies.md).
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
    const api = (window.claude as any)?.settings;
    if (!api) { setValue('default'); return undefined; }
    Promise.resolve(api.get(FIELD)).then((raw) => { if (!cancelled) setValue(choiceOf(raw)); }, () => { if (!cancelled) setValue('default'); });
    return () => { cancelled = true; };
  }, []);

  const save = (next: Choice) => {
    const previous = value;
    setValue(next);
    setFailed(null);
    const api = (window.claude as any)?.settings;
    // "Ask when their settings differ" is Claude Code's default: the field is removed rather than written.
    Promise.resolve(api?.set(FIELD, next === 'default' ? null : next)).then((ok) => {
      if (ok === false) { setValue(previous); setFailed(next); }
    }, () => { setValue(previous); setFailed(next); });
  };

  // WHY the dropdown moves under the text on phones (2026-12-12 iPhone sweep): beside it, a 240px dropdown left the title
  // and description ~120px — one or two words per line. Shrinking it instead would cut "Ask when their settings differ"
  // short in the open list too (the list is as wide as the box). Desktop keeps it beside the text.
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
      {/* The one real cause: Claude Code's settings file was locked by another writer, or could not be written. */}
      {failed && <ErrorState message="Couldn't save this setting to Claude Code's settings file." onRetry={() => save(failed)} />}
    </section>
  );
}
