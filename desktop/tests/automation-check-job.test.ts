import { describe, expect, it } from 'vitest';
import { checkJob } from '../src/main/automations/check-job';
import { draftFromProposal, DEFAULT_AUTOMATION_MODEL } from '../src/shared/propose-automation';

describe('the check every automation passes', () => {
  const made = draftFromProposal({
    name: 'N', instruction: 'Do it', start: { kind: 'schedule', every: 'week', at: '7:00', day: 'Friday' },
    permissions: [{ kind: 'folder', mode: 'ask', folder: '~/Downloads', change: true }, { kind: 'command', mode: 'allow', command: 'ls *' }, { kind: 'site', mode: 'allow', site: 'example.com' }],
  }, { id: 'job-1', model: DEFAULT_AUTOMATION_MODEL });
  const draft = made.ok ? made.draft : null;

  it('passes what the app itself makes, setting for setting and in the same order', () => {
    const { usage: _usage, ...kept } = draft!;
    expect(JSON.stringify(checkJob(kept))).toBe(JSON.stringify(kept));
  });
  it('drops what it does not know and refuses a setting of the wrong kind', () => {
    expect(checkJob({ ...draft, somethingElse: 1 })).not.toHaveProperty('somethingElse');
    for (const over of [{ id: '../x' }, { whenAsk: 'maybe' }, { tools: [{}] }, { start: { kind: 'sometimes' } }, { enabled: 'yes' }]) expect(checkJob({ ...draft, ...over })).toBeNull();
  });
  it('every draft the app makes from loosely worded proposals can be saved', () => {
    const starts = [
      { kind: 'schedule', every: 'day', at: ' 7:00 ' }, { kind: 'schedule', every: 'day', at: '07:00' }, { kind: 'schedule', every: 'day', at: '25:00' }, { kind: 'schedule', every: 'day', at: '7pm' },
      { kind: 'schedule', every: 'week', at: '7:00', day: 'monday' }, { kind: 'schedule', every: 'week', at: '7:00', day: 'Monday' }, { kind: 'schedule', every: 'hour', hours: 2.5 }, { kind: 'schedule', every: 'hour', hours: 900 },
      { kind: 'button', label: 'x'.repeat(5000) }, { kind: 'button' }, { kind: 'event', event: 'y'.repeat(5000) },
    ];
    const permissions = [[], [{ kind: 'folder', mode: 'sometimes', folder: ' ~/x ', change: 'yes' }], [{ kind: 'command', command: 'ls', label: 'z'.repeat(5000) }], [{ kind: 'site', site: 'https://a.example.com/path' }]];
    const ctx = { id: 'job-1', model: { name: 'm', runsOn: { runtime: 'native' as const, providerId: 'p', modelId: 'm' }, subscription: false }, page: { kind: 'page' as const, id: 'page-1', name: 'Money', icon: 'money' as const }, project: { kind: 'project' as const, id: '/home/x/p', name: 'p' } };
    let made = 0;
    for (const start of starts) for (const perms of permissions) {
      const r = draftFromProposal({ name: 'n'.repeat(5000), instruction: 'i'.repeat(50_000), start, permissions: perms, extra: 1 }, ctx);
      if (!r.ok) continue; // refused before any draft: the assistant is told what is wrong
      made++;
      expect(checkJob({ ...r.draft, enabled: true }), JSON.stringify({ start, perms }).slice(0, 200)).not.toBeNull();
    }
    expect(made).toBeGreaterThan(20);
  });
});
