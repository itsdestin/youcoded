// @vitest-environment jsdom
// "Continue here" for a chat whose model this device lacks asks for one with the app's chooser and goes on; it never words that as a refusal.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ResumeOptionsForm } from '../src/renderer/components/ResumeOptions';
import { carryPick, continueHereAsking, keepModelPick, resumeVersionAsking, setModelChooser } from '../src/renderer/components/mesh/model-ask';

const missing = { ok: false as const, failure: { reason: 'model-missing' as const } };
const claude = (continueHere: ReturnType<typeof vi.fn>) => { (window as unknown as { claude: unknown }).claude = { mesh: { continueHere } }; };
const chooser = (pick: { providerId: string; modelId: string } | null) => setModelChooser((answer) => { if (answer) queueMicrotask(() => answer(pick && { binding: pick })); });
afterEach(() => setModelChooser(null));

describe('continueHereAsking', () => {
  it('asks for a model and continues with the pick', async () => {
    const call = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce({ ok: true, sessionId: 's' }); claude(call);
    chooser({ providerId: 'p', modelId: 'm' });
    expect(await continueHereAsking({ chatId: 'native:abc' })).toMatchObject({ ok: true });
    expect(call).toHaveBeenLastCalledWith({ chatId: 'native:abc', binding: { providerId: 'p', modelId: 'm' } });
  });
  it('a Claude Code chat is offered Claude\'s models and continues with the one picked', async () => {
    const call = vi.fn().mockResolvedValueOnce({ ok: false, failure: { reason: 'model-missing', detail: 'claude-code' } }).mockResolvedValueOnce({ ok: true, sessionId: 's' }); claude(call);
    const asked: Array<boolean | undefined> = [];
    setModelChooser((answer, isClaude) => { if (answer) { asked.push(isClaude); queueMicrotask(() => answer({ model: 'haiku' })); } });
    expect(await continueHereAsking({ chatId: 'claude-code:abc' })).toMatchObject({ ok: true });
    expect(asked).toEqual([true]);
    expect(call).toHaveBeenLastCalledWith({ chatId: 'claude-code:abc', model: 'haiku' });
  });
  it('closing the chooser changes nothing and says nothing', async () => {
    const call = vi.fn().mockResolvedValue(missing); claude(call); chooser(null);
    expect(await continueHereAsking({ chatId: 'native:abc' })).toEqual({ ok: false, failure: { reason: 'cancelled' } });
    expect(call).toHaveBeenCalledTimes(1);
  });
});

// One resume asks for a model at most once: the pick travels with whatever is asked next, wherever it was made.
describe('the model picked during one resume', () => {
  const pick = { binding: { providerId: 'p', modelId: 'm' } };
  const noProject = { ok: false as const, failure: { reason: 'project-missing' as const } };
  const arriving = { ok: false as const, failure: { reason: 'chat-arriving' as const } };
  const done = { ok: true as const, sessionId: 's' };
  const run = async (from: 'box' | 'chooser', between: typeof noProject | typeof arriving, kind: 'native' | 'claude-code') => {
    const chat = `${kind}:${from}-${between.failure.reason}`; const mine = kind === 'native' ? pick : { model: 'haiku' };
    const missingHere = { ok: false as const, failure: { reason: 'model-missing' as const, ...(kind === 'native' ? {} : { detail: 'claude-code' }) } };
    let asked = 0; setModelChooser((answer) => { if (answer) { asked++; queueMicrotask(() => answer(mine)); } });
    const has = (r: object) => (kind === 'native' ? 'binding' in r : 'model' in r);
    let step = 0; const call = vi.fn(async (r: object) => (!has(r) ? missingHere : step++ === 0 ? between : done)); claude(call);
    if (from === 'box') keepModelPick(chat, mine);
    await continueHereAsking({ chatId: chat });
    const last = await continueHereAsking({ chatId: chat, ...(between === noProject ? { talkOnly: true } : {}) });
    return { asked, last, sent: call.mock.lastCall![0], mine };
  };
  const rows = (['box', 'chooser'] as const).flatMap((from) => [noProject, arriving].flatMap((between) => (['native', 'claude-code'] as const).map((kind) => ({ from, between, kind, then: between.failure.reason }))));
  it.each(rows)('picked in the $from, then $then, $kind', async ({ from, between, kind }) => {
    const r = await run(from, between, kind);
    expect(r.last).toEqual(done);
    expect(r.asked).toBe(from === 'box' ? 0 : 1);
    expect(r.sent).toMatchObject(r.mine);
  });
  it('is forgotten once the chat runs, and when the person backs out', async () => {
    const call = vi.fn().mockResolvedValue(done); claude(call);
    keepModelPick('native:a', pick); await continueHereAsking({ chatId: 'native:a' }); await continueHereAsking({ chatId: 'native:a' });
    expect(call).toHaveBeenLastCalledWith({ chatId: 'native:a' });
    keepModelPick('native:b', pick); keepModelPick('native:b', null); await continueHereAsking({ chatId: 'native:b' });
    expect(call).toHaveBeenLastCalledWith({ chatId: 'native:b' });
  });
  it('dies with the press it was picked for: a later press that picks nothing sends nothing', async () => {
    const other = { ok: false as const, failure: { reason: 'chat-too-big' as const } };
    const call = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce(other).mockResolvedValue(done); claude(call); chooser(pick.binding);
    await continueHereAsking({ chatId: 'native:c', press: '1' }); await continueHereAsking({ chatId: 'native:c', press: '2' });
    expect(call).toHaveBeenLastCalledWith({ chatId: 'native:c', press: '2' });
    // still arriving when its press gave up: the next press starts clean too
    const late = vi.fn().mockResolvedValueOnce(arriving).mockResolvedValue(done); claude(late);
    keepModelPick('native:d', pick); await continueHereAsking({ chatId: 'native:d', press: '1' }); await continueHereAsking({ chatId: 'native:d', press: '2' });
    expect(late).toHaveBeenLastCalledWith({ chatId: 'native:d', press: '2' });
  });
  it('follows a watched version to the chat it turns out to be; another version asks for its own', async () => {
    const call = vi.fn().mockResolvedValue(noProject); claude(call);
    await continueHereAsking({ version: 'ab12', binding: pick.binding }); carryPick('ab12', 'native:v'); await continueHereAsking({ chatId: 'native:v' });
    expect(call).toHaveBeenLastCalledWith({ chatId: 'native:v', ...pick });
    const resumeSecondVersion = vi.fn().mockResolvedValue(done);
    (window as unknown as { claude: unknown }).claude = { mesh: { resumeSecondVersion } };
    await resumeVersionAsking('native:v', 'cd34');
    expect(resumeSecondVersion).toHaveBeenCalledWith('native:v', 'cd34');
  });
});

// Where picked: every screen's model box is the same form, so its button is where the pick is taken; the other pickers hand theirs to the same place.
describe('where the model was picked', () => {
  const binding = { providerId: 'p', modelId: 'm' };
  const missingNative = { ok: false as const, failure: { reason: 'model-missing' as const } };
  const done = { ok: true as const, sessionId: 's' };
  const form = (id: string, provider: 'native' | 'claude', pick: object | null) => {
    const onResume = vi.fn();
    (window as unknown as { claude: unknown }).claude = { session: {}, providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) } };
    const options = { pickedFor: () => pick, shown: () => false, setOwn: () => {}, setDangerous: () => {}, newWindow: false, setNewWindow: () => {}, bindingFor: () => binding, choiceFor: () => ({ runtime: 'antigravity' }), select: () => {}, resumingId: null };
    render(<ResumeOptionsForm session={{ sessionId: id, provider, projectPath: '/p' } as any} options={options as any} onResume={onResume} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resume session' })); cleanup();
    return onResume;
  };
  it.each([
    { provider: 'native' as const, chat: 'native:box', pick: { binding } },
    { provider: 'claude' as const, chat: 'claude-code:box', pick: { model: 'haiku' } },
  ])('the box of any screen (Resume list, side panel, Projects preview): $provider', async ({ provider, chat, pick }) => {
    expect(form('box', provider, pick)).toHaveBeenCalled();
    const call = vi.fn().mockResolvedValue(done); claude(call);
    await continueHereAsking({ chatId: chat });
    expect(call).toHaveBeenLastCalledWith({ chatId: chat, ...pick });
  });
  it('a press with an untouched box carries no earlier pick', async () => {
    keepModelPick('claude-code:again', { model: 'haiku' }); form('again', 'claude', null);
    const call = vi.fn().mockResolvedValue(done); claude(call);
    await continueHereAsking({ chatId: 'claude-code:again' });
    expect(call).toHaveBeenLastCalledWith({ chatId: 'claude-code:again' });
  });
  it.each([
    { name: 'native', chat: 'native:row', pick: { binding }, refusal: missingNative },
    { name: 'claude', chat: 'claude-code:row', pick: { model: 'haiku' }, refusal: { ok: false as const, failure: { reason: 'model-missing' as const, detail: 'claude-code' } } },
  ])('the row\'s box, for another version whose model is missing here: used, not asked ($name)', async ({ chat, pick, refusal }) => {
    let asked = 0; setModelChooser((answer) => { if (answer) { asked++; queueMicrotask(() => answer(null)); } });
    const resumeSecondVersion = vi.fn().mockResolvedValueOnce(refusal).mockResolvedValueOnce(done);
    (window as unknown as { claude: unknown }).claude = { mesh: { resumeSecondVersion } };
    expect(await resumeVersionAsking(chat, 'ef56', pick)).toEqual(done);
    expect(resumeSecondVersion).toHaveBeenLastCalledWith(chat, 'ef56', pick);
    expect(asked).toBe(0);
  });
  it('the row\'s box is not applied to a version whose own model is here; a pick that is missing too opens the chooser', async () => {
    const here = vi.fn().mockResolvedValue(done);
    (window as unknown as { claude: unknown }).claude = { mesh: { resumeSecondVersion: here } };
    await resumeVersionAsking('native:row2', 'ef56', { binding });
    expect(here).toHaveBeenCalledWith('native:row2', 'ef56');
    let asked = 0; setModelChooser((answer) => { if (answer) { asked++; queueMicrotask(() => answer(null)); } });
    (window as unknown as { claude: unknown }).claude = { mesh: { resumeSecondVersion: vi.fn().mockResolvedValue(missingNative) } };
    await resumeVersionAsking('native:row3', 'ef56', { binding });
    expect(asked).toBe(1);
  });
});
