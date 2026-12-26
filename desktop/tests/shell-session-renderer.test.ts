// What the renderer draws for a shell session (a plain terminal, no model or transcript): no composer that
// sends nowhere, no "Model unknown" chip, no toggle to an empty chat pane, no slash command typed at the
// prompt. The screen around these pure functions is in app-chats-and-screens.test.tsx.
import { describe, it, expect } from 'vitest';
import { sessionRuntimeLabel } from '../src/renderer/components/header/session-runtime-label';
import { modelChipFor, supportsAliasCycling } from '../src/renderer/components/model-chip';
import { canPtySend } from '../src/renderer/state/pty-input-gate';
import { routeSlashResult } from '../src/renderer/state/native-slash-actions';

describe('a shell session in the renderer', () => {
  describe('the session says what it is', () => {
    it('labels a shell session by its shell, not as Claude Code', () => {
      const label = sessionRuntimeLabel({ provider: 'shell', shellName: 'fish' });
      expect(label.runtime).toBe('Terminal');
      expect(label.text).toContain('fish');
      expect(label.text).not.toContain('Claude');
    });

    it('still labels a shell session honestly when the shell name is missing', () => {
      const label = sessionRuntimeLabel({ provider: 'shell' });
      expect(label.runtime).toBe('Terminal');
      expect(label.text).not.toMatch(/undefined|Claude/);
    });

    it('leaves the Claude Code and native labels alone', () => {
      expect(sessionRuntimeLabel({ provider: 'claude' }).runtime).toBe('Claude Code');
      expect(sessionRuntimeLabel({ provider: 'native', harnessId: 'coder' }).runtime).toBe('YouCoded Coder');
    });
  });

  describe('no model', () => {
    it('shows no model chip at all — not the red "Model unknown" one', () => {
      expect(modelChipFor({ provider: 'shell' }, 'unknown')).toBeUndefined();
      expect(modelChipFor({ provider: 'shell' }, 'sonnet')).toBeUndefined();
    });

    it('a Claude session still gets its chip', () => {
      expect(modelChipFor({ provider: 'claude' }, 'sonnet')).toEqual({ kind: 'alias', alias: 'sonnet' });
    });

    it('refuses the Shift+Space alias cycle, which would type /model at a prompt', () => {
      expect(supportsAliasCycling({ provider: 'shell' })).toBe(false);
      expect(supportsAliasCycling({ provider: 'claude' })).toBe(true);
    });
  });

  describe('the app never types Claude Code text at the user\'s prompt', () => {
    it('refuses every programmatic PTY write to a shell session', () => {
      // A shell session HAS a PTY, so this is "must not", not "cannot": /sync,
      // /config, /model and skill invocations all funnel through this gate.
      expect(canPtySend({ provider: 'shell' }, undefined)).toBe(false);
      expect(canPtySend({ provider: 'claude' }, undefined)).toBe(true);
      expect(canPtySend({ provider: 'native' }, undefined)).toBe(false);
    });

    it("reports a slash command as unavailable instead of typing it", () => {
      const r = routeSlashResult('shell', { handled: true, alsoSendToPty: '/cost\r' });
      expect(r).toEqual({ via: 'none-native-no-pty', command: '/cost' });
    });

    it('a Claude Code session still routes to its PTY', () => {
      expect(routeSlashResult('claude', { handled: true, alsoSendToPty: '/cost\r' }))
        .toEqual({ via: 'pty', text: '/cost\r' });
    });
  });
});
