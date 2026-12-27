// A mode step or /fast /effort asked for by another device is never typed onto a half-typed draft in the running device's terminal (watching deck W-13: full parity).
import { afterEach, describe, expect, it } from 'vitest';
import { readBoxDraft } from '../../src/shared/cc-input-focus';
import { CHANNEL_TABLE } from '../../src/main/ipc/channel-table';
import { bindSessionOps } from '../../src/main/ipc/session';
import { IPC } from '../../src/shared/backend-contract';

const RULE = '─'.repeat(60);
const box = (inside: string) => ['  some earlier reply', RULE, inside, RULE, '  ? for shortcuts'].join('\n');

describe('reading what is typed in the message box', () => {
  it('an empty box, and the greyed hint in an empty box, are no draft', () => {
    expect(readBoxDraft(box('❯ '))).toBe('');
    expect(readBoxDraft(box('❯ Try "fix the failing test"'))).toBe('');
  });
  it('typed words are a draft, however many lines', () => {
    expect(readBoxDraft(box('❯ refactor the'))).toBe('refactor the');
    expect(readBoxDraft(box('❯ line one\n  line two'))).toBe('line one\nline two');
  });
  it('no readable box is no answer (null), never "empty"', () => {
    expect(readBoxDraft('just words')).toBeNull();
    expect(readBoxDraft(null)).toBeNull();
  });
});

describe('the running device\'s mode calls', () => {
  afterEach(() => bindSessionOps(null));
  const run = async (name: string, draft: string | null, payload: object) => {
    const typed: string[] = [];
    bindSessionOps({ sessionManager: { getSession: () => ({ provider: 'claude' }), sendInput: (_s: string, t: string) => { typed.push(t); return true; } }, screens: { queueInputBlock: () => null, boxDraft: () => draft } } as never);
    const def = CHANNEL_TABLE.find((d) => d.name === name)!;
    return { out: await (def.handler as (p: unknown, c: unknown) => Promise<any>)({ sessionId: 's', ...payload }, { door: 'remote', peer: true, runtime: { } }), typed };
  };
  it.each([[IPC.MODE_CYCLE, {}], [IPC.MODE_SET, { setting: 'fast', value: 'on' }]])('%s with a half-typed draft is refused loudly and types nothing', async (name, payload) => {
    const r = await run(name, 'refactor the', payload);
    expect(r.out).toMatchObject({ status: 'refused', reason: 'draft-in-terminal' });
    expect(r.typed).toEqual([]);
  });
  it('an unreadable box is refused too, and an empty one goes ahead', async () => {
    expect((await run(IPC.MODE_CYCLE, null, {})).out).toMatchObject({ reason: 'draft-in-terminal' });
    const ok = await run(IPC.MODE_CYCLE, '', {});
    expect(ok.out).toEqual({ status: 'done' }); expect(ok.typed).toEqual(['\x1b[Z']);
  });
});
