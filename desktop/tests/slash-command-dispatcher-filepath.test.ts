// A pasted absolute path is not a slash command (it must not be consumed as "skill not found"). The
// discriminator is the COMMAND WORD: no real command contains a second '/' (skill ids namespace with ':').
import { describe, it, expect } from 'vitest';
import { dispatchSlashCommand } from '../src/renderer/state/slash-command-dispatcher';

function dispatch(raw: string) {
  return dispatchSlashCommand({
    raw,
    sessionId: 'sess-1',
    view: 'chat',
    files: [],
    dispatch: () => {},
    timeline: [],
    callbacks: {},
    deferUiEffectsToRuntime: false,
  } as any);
}

describe('dispatchSlashCommand — absolute paths are text, not commands', () => {
  for (const path of [
    '/home/destin/youcoded-dev/ROADMAP.md',
    '/Users/destin/notes.txt',
    '/tmp/x.log',
    '/etc/hosts',
  ]) {
    it(`treats ${path} as plain text`, () => {
      const r = dispatch(path);
      expect(r.handled).toBe(false);
      // The bug: an invoke-skill intent here makes the native route claim the
      // input as consumed, which is what wiped the box.
      expect(r.nativeAction).toBeUndefined();
      // WHY the cast: `rewritten` exists only on the handled:false arm of the
      // result union, and expect() does not narrow — reads the same field.
      expect((r as { rewritten?: string }).rewritten).toBeUndefined();
    });
  }

  // Card #62(h): a path at the top level, or one with a space in its first folder, has no second '/' in the word.
  for (const path of ['/README.md', '/My Files/notes.md', '/My Documents/Tax Returns/2025.pdf', '/notes.txt what is this?']) {
    it(`treats ${path} as plain text`, () => {
      const r = dispatch(path);
      expect(r.handled).toBe(false);
      expect(r.nativeAction).toBeUndefined();
    });
  }

  it('a skill or command keeps a path or a dotted word as its arguments', () => {
    for (const raw of ['/journal docs/notes.md', '/review src/app.ts please', '/deploy.prod now', '/Journal about today']) {
      expect(dispatch(raw).nativeAction, raw).toMatchObject({ kind: 'invoke-skill' });
    }
  });

  it('a path with a question after it is still text', () => {
    const r = dispatch('/home/destin/a b.md what does this do?');
    expect(r.handled).toBe(false);
    expect(r.nativeAction).toBeUndefined();
  });

  it('still dispatches a real built-in command', () => {
    expect(dispatch('/clear').handled).toBe(true);
  });

  it('still routes an unknown single-word command to the skill path', () => {
    // M3 item 1 — /skill-name must keep working; this is the regression guard
    // for narrowing the branch above.
    const r = dispatch('/journal');
    expect(r.nativeAction).toEqual({ kind: 'invoke-skill', skill: 'journal' });
  });

  it('still passes a path as an ARGUMENT to a real command', () => {
    const r = dispatch('/theme-builder /home/destin/wallpaper.png');
    expect(r.nativeAction).toEqual({
      kind: 'invoke-skill', skill: 'theme-builder', args: '/home/destin/wallpaper.png',
    });
  });
});
