// Putting a stranger's notes in front of the assistant is a yes given on the computer: a paired phone or
// browser may read them and say Don't use, never Allow.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const answerNotes = vi.fn(async () => ({ ok: true as const }));
vi.mock('../src/main/pages/sharing/sharing-service', () => ({ getPageSharingService: () => ({ answerNotes }) }));

import { pageSharingChannels } from '../src/main/ipc/page-sharing';

const channel = pageSharingChannels.find((d) => d.name === 'pageshare:answer-notes')!;
const ask = (allow: boolean, ctx: object) => channel.handler({ pageId: 'p', allow, hash: 'h' } as never, ctx as never);

beforeEach(() => answerNotes.mockClear());

describe('answering a page’s notes', () => {
  it('refuses Allow from a paired screen, writing nothing', async () => {
    expect(await ask(true, { door: 'remote', clientId: 'c' })).toMatchObject({ ok: false, message: 'Finish on your computer.' });
    expect(answerNotes).not.toHaveBeenCalled();
  });

  it('takes Don’t use from a paired screen', async () => {
    expect(await ask(false, { door: 'remote', clientId: 'c' })).toMatchObject({ ok: true });
    expect(answerNotes).toHaveBeenCalledWith('p', false, 'h');
  });

  it('takes Allow from the computer, and from the Android app’s own page', async () => {
    await ask(true, { door: 'desktop' });
    await ask(true, { door: 'remote', clientId: 'own', desktop: {} });
    expect(answerNotes).toHaveBeenCalledTimes(2);
  });
});
