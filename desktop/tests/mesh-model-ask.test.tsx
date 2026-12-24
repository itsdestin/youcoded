// @vitest-environment jsdom
// "Continue here" for a chat whose model this device lacks asks for one with the app's chooser and goes on; it never words that as a refusal.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { continueHereAsking, setModelChooser } from '../src/renderer/components/mesh/model-ask';

const missing = { ok: false as const, failure: { reason: 'model-missing' as const } };
const claude = (continueHere: ReturnType<typeof vi.fn>) => { (window as unknown as { claude: unknown }).claude = { mesh: { continueHere } }; };
const chooser = (pick: { providerId: string; modelId: string } | null) => setModelChooser((answer) => { if (answer) queueMicrotask(() => answer(pick)); });
afterEach(() => setModelChooser(null));

describe('continueHereAsking', () => {
  it('asks for a model and continues with the pick', async () => {
    const call = vi.fn().mockResolvedValueOnce(missing).mockResolvedValueOnce({ ok: true, sessionId: 's' }); claude(call);
    chooser({ providerId: 'p', modelId: 'm' });
    expect(await continueHereAsking({ chatId: 'native:abc' })).toMatchObject({ ok: true });
    expect(call).toHaveBeenLastCalledWith({ chatId: 'native:abc', binding: { providerId: 'p', modelId: 'm' } });
  });
  it('closing the chooser changes nothing and says nothing', async () => {
    const call = vi.fn().mockResolvedValue(missing); claude(call); chooser(null);
    expect(await continueHereAsking({ chatId: 'native:abc' })).toEqual({ ok: false, failure: { reason: 'cancelled' } });
    expect(call).toHaveBeenCalledTimes(1);
  });
});
