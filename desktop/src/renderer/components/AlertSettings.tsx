// Settings → Notifications: the computer-alert switches and "Send a test". The sound controls sit under them
// (SoundSettings.tsx). Shown only where capabilities.systemAlerts: the computer's own window.
import { useCallback, useEffect, useState } from 'react';
import type { AlertPrefs, AlertSettings } from '../../shared/alert-types';
import { getCapabilities } from '../platform';
import { Toggle } from './settings-toggle';
import { Button, Callout, ErrorState, SectionLabel, SettingRow } from './ui';

type TestState = { phase: 'idle' | 'sending' | 'sent' } | { phase: 'failed'; error: string };

export function useAlertSettings() {
  const available = getCapabilities().systemAlerts;
  const [settings, setSettings] = useState<AlertSettings | null>(null);
  const [problem, setProblem] = useState<'load' | 'save' | null>(null);
  const [lastPatch, setLastPatch] = useState<Partial<AlertPrefs>>({});
  const [test, setTest] = useState<TestState>({ phase: 'idle' });

  const reload = useCallback(() => {
    if (!available) return;
    setTest({ phase: 'idle' }); // a reopened popup does not repeat an old test's answer
    window.claude.alerts.get().then(
      (next) => { setSettings(next); setProblem(null); },
      () => setProblem('load'),
    );
  }, [available]);
  useEffect(reload, [reload]);

  const change = useCallback((patch: Partial<AlertPrefs>) => {
    setLastPatch(patch);
    setProblem(null);
    // The switch moves at once; a failed save puts it back.
    setSettings((s) => (s ? { ...s, ...patch } : s));
    window.claude.alerts.set(patch).then(setSettings, () => {
      // Read back what is really saved, then say the change was not.
      window.claude.alerts.get().then(
        (saved) => { setSettings(saved); setProblem('save'); },
        () => setProblem('load'),
      );
    });
  }, []);

  const sendTest = useCallback(() => {
    setTest({ phase: 'sending' });
    window.claude.alerts.test().then(
      (r) => setTest(r.ok ? { phase: 'sent' } : { phase: 'failed', error: r.error ?? '' }),
      (e) => setTest({ phase: 'failed', error: String(e?.message ?? e) }),
    );
  }, []);

  return { available, settings, problem, test, reload, change, retrySave: () => change(lastPatch), sendTest };
}

const ROWS: ReadonlyArray<{ key: keyof AlertPrefs; title: string; description: string }> = [
  { key: 'replyFinished', title: 'Reply finished', description: 'A chat is done replying' },
  { key: 'waiting', title: 'Waiting for you', description: 'A chat needs your approval or an answer' },
];

export function AlertsSection({ alerts }: { alerts: ReturnType<typeof useAlertSettings> }) {
  const { settings, problem, test } = alerts;
  if (!alerts.available) return null;
  const supported = settings?.supported !== false;
  // A test that just worked outranks the failure read when the popup opened.
  const failure = test.phase === 'failed' ? test.error : test.phase === 'sent' ? undefined : settings?.failure;

  return (
    <section>
      <SectionLabel className="mb-2">Alerts on this computer</SectionLabel>
      {problem === 'load' && <ErrorState message="Your alert settings could not be loaded." onRetry={alerts.reload} />}
      {settings && (
        <div className="space-y-2">
          {!supported && <Callout tone="warning">This computer can&apos;t show alerts.</Callout>}
          {ROWS.map((row) => (
            <SettingRow
              key={row.key}
              variant="item"
              title={row.title}
              description={row.description}
              disabled={!supported}
              control={
                <Toggle
                  label={row.title}
                  enabled={supported && settings[row.key]}
                  disabled={!supported}
                  onToggle={() => alerts.change({ [row.key]: !settings[row.key] })}
                />
              }
            />
          ))}
          {problem === 'save' && <ErrorState message="That could not be saved." onRetry={alerts.retrySave} />}
          <p className="text-3xs text-fg-muted">
            Only when you&apos;re not looking at that chat. An alert shows the chat&apos;s name, never its messages.
          </p>
          {supported && (failure !== undefined ? (
            <ErrorState message="Your computer didn't show the alert." details={failure || undefined}
              onRetry={alerts.sendTest} busy={test.phase === 'sending'} />
          ) : (
            // Stacked: beside each other the sentence squeezes the button on a narrow window.
            <div className="flex flex-col items-start gap-2">
              <Button variant="secondary" size="sm" onClick={alerts.sendTest} disabled={test.phase === 'sending'}>
                {test.phase === 'sending' ? 'Sending…' : 'Send a test'}
              </Button>
              {test.phase === 'sent' && (
                <span role="status" className="text-3xs text-fg-muted">
                  Sent. Nothing showed? Allow YouCoded in your computer&apos;s notification settings.
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
