// @vitest-environment jsdom
// The screen half of native-user-commands.test.ts: what a pick or a typed line sends, and what a refusal says.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dispatchSlashCommand, type DispatcherInput } from '../src/renderer/state/slash-command-dispatcher';
import { routeSlashResult, runNativeSlashAction } from '../src/renderer/state/native-slash-actions';
import { clearChatNotice, getChatNotice } from '../src/renderer/state/chat-notice-store';
import { commandRunsByName } from '../src/renderer/utils/drawer-availability';
import type { CommandEntry } from '../src/shared/types';

const SID = 's';
const dispatch = (raw: string) => dispatchSlashCommand({
  raw, sessionId: SID, view: 'chat', files: [], dispatch: vi.fn(), timeline: [], callbacks: {},
} as DispatcherInput);
const fromFile: CommandEntry = { name: '/fix-issue', description: '', source: 'filesystem', clickable: true };

beforeEach(() => clearChatNotice(SID));

describe('picking or typing your own command in a built-in chat', () => {
  it('a command file picked from the list is run by name, not typed into a terminal that is not there', () => {
    expect(commandRunsByName(fromFile, 'native')).toBe(true);
    expect(routeSlashResult('native', dispatch(fromFile.name))).toEqual({ via: 'native', action: { kind: 'invoke-skill', skill: 'fix-issue' } });
  });

  it('Claude Code chats still get the file command typed into their terminal', () => {
    expect(commandRunsByName(fromFile, 'claude')).toBe(false);
    expect(commandRunsByName(fromFile, undefined)).toBe(false);
  });

  it('what follows the name on a new line is its arguments', () => {
    expect(dispatch('/fix-issue\n42 please').nativeAction).toEqual({ kind: 'invoke-skill', skill: 'fix-issue', args: '42 please' });
  });
});

describe('when a command cannot run', () => {
  const answer = async (result: unknown) => {
    (window as any).claude = { native: { invokeSkill: vi.fn().mockResolvedValue(result) } };
    await runNativeSlashAction({ kind: 'invoke-skill', skill: 'x' }, { sessionId: SID, dispatch: vi.fn() });
    return getChatNotice(SID);
  };

  it('an unreadable command file is named, with the real error and Try again', async () => {
    const notice = await answer({ ok: false, reason: 'unreadable', file: '/p/.claude/commands/x.md', detail: 'EACCES' });
    expect(notice?.text).toBe("Couldn't run /x: /p/.claude/commands/x.md couldn't be read (EACCES).");
    expect(notice?.tone).toBe('error');
    expect(notice?.actions?.map((a) => a.label)).toEqual(['Try again']);
  });

  it('a Claude-Code-only command says it is not available here', async () => {
    const notice = await answer({ ok: false, reason: 'not-a-skill', detail: 'claude-code-only' });
    expect(notice?.text).toBe("/x isn't available in YouCoded-runtime sessions yet.");
  });
});
