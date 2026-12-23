// The loading strip's feed: one push per real change, nothing for a local model the engine has not listed yet.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { wireLocalModelPushes } from '../src/main/local-model-pushes';

const model = (state: string) => ({ id: 'm', state, sizeBytes: 1, loadedBytes: undefined });

describe('wireLocalModelPushes', () => {
  it('pushes a chat its model state on change only, and again after it is forgotten', async () => {
    const engine = Object.assign(new EventEmitter(), { latestModels: () => [], loadModel: vi.fn(async () => {}) });
    const host = Object.assign(new EventEmitter(), {
      setModelReleasedHandler: vi.fn(), sessionsForModel: () => ['s'],
      localModelForSession: async () => 'm', prewarmLocal: vi.fn(async () => {}),
    });
    const publish = vi.fn();
    const models = wireLocalModelPushes({ engineManager: engine as any, modelManager: new EventEmitter() as any, nativeHost: host as any, send: vi.fn(), publish });
    models.warm('s');
    await vi.waitFor(() => expect(host.prewarmLocal).toHaveBeenCalled());
    expect(publish).not.toHaveBeenCalled();
    engine.emit('models-changed', [model('loading')]);
    engine.emit('models-changed', [model('loading')]);
    expect(publish).toHaveBeenCalledTimes(1);
    models.forget('s');
    engine.emit('models-changed', [model('loading')]);
    expect(publish).toHaveBeenCalledTimes(2);
  });
});
