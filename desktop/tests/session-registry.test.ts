// The one place per-chat values are filled and forgotten (state/session-registry.ts).
import { describe, it, expect } from 'vitest';
import { emptyRegistry, sessionRegistryReducer as reduce, type SessionRegistryAction, type SessionRegistryState } from '../src/renderer/state/session-registry';

const run = (...actions: SessionRegistryAction[]) => actions.reduce(reduce, emptyRegistry);
const arrive = (id: string): SessionRegistryAction => ({
  type: 'add', arriving: [{ info: { id, name: id }, view: 'chat', permissionMode: 'normal', model: 'sonnet', started: true }],
});
/** A chat with every value held. */
const full = (id: string): SessionRegistryState => run(arrive(id),
  { type: 'nativeMode', id, mode: 'ask' }, { type: 'quiet', id }, { type: 'moved', id, info: { device: 'd' } });
/** Which of a chat's values are still held. */
const held = (s: SessionRegistryState, id: string) => [
  s.sessions.some((x) => x.id === id) && 'tab', s.views.has(id) && 'view', s.permissionModes.has(id) && 'permission',
  s.nativeModes.has(id) && 'native', s.models.has(id) && 'model', s.started.has(id) && 'started',
  s.quiet.has(id) && 'quiet', s.moved.has(id) && 'moved',
].filter(Boolean);

describe('session registry: what each way of leaving forgets', () => {
  it('a closed chat leaves nothing behind', () => {
    expect(held(reduce(full('a'), { type: 'remove', id: 'a' }), 'a')).toEqual([]);
  });
  it('a chat moved to another window keeps only its model', () => {
    expect(held(reduce(full('a'), { type: 'release', id: 'a' }), 'a')).toEqual(['model', 'moved']);
  });
  it('a chat another device took over keeps its tab and the word of it', () => {
    expect(held(reduce(full('a'), { type: 'takenOver', id: 'a' }), 'a')).toEqual(['tab', 'moved']);
  });
  it('another computer starts from nothing', () => {
    expect(reduce(full('a'), { type: 'reset' })).toEqual(emptyRegistry);
  });
});

describe('session registry: arriving', () => {
  it('a chat announced again keeps what is held, and takes the new name only when asked', () => {
    const first = reduce(run(arrive('a')), { type: 'permissionMode', id: 'a', mode: 'plan' });
    const again = (rename: boolean) => reduce(first, {
      type: 'add', rename, arriving: [{ info: { id: 'a', name: 'renamed' }, view: 'terminal', permissionMode: 'normal' }],
    });
    expect(again(false)).toBe(first);
    expect(again(true).sessions.map((s) => s.name)).toEqual(['renamed']);
    expect(again(true).permissionModes.get('a')).toBe('plan');
  });

  it('a change to one value leaves the tab list and the other values as the same objects', () => {
    const before = run(arrive('a'), arrive('b'));
    const after = reduce(before, { type: 'model', id: 'a', model: 'haiku' });
    expect(after.sessions).toBe(before.sessions);
    expect(after.permissionModes).toBe(before.permissionModes);
    expect(after.models).not.toBe(before.models);
  });

  it('an admitted hand-off takes its placeholder tab\'s position and clears it', () => {
    const before = run(arrive('a'), arrive('tab'), arrive('b'));
    const after = reduce(before, { type: 'admit', tabId: 'tab', info: { id: 'real' }, permissionMode: 'normal', model: 'sonnet', started: false });
    expect(after.sessions.map((s) => s.id)).toEqual(['a', 'real', 'b']);
    expect(held(after, 'tab')).toEqual([]);
  });
});
