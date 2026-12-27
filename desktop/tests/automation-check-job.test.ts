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
});
