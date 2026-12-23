import { describe, it, expect } from 'vitest';
import { engineStartupMessage, splitEngineOutput } from '../src/shared/engine-output';
import { errorCardCopy } from '../src/renderer/components/error-card-copy';

describe('an engine that dies at start', () => {
  const log = 'load_backend: loaded Vulkan backend\nsrv start: error: couldn\'t bind to 127.0.0.1:8080\nmain: exiting';

  it('is one sentence with the engine\'s own error line, the log kept apart', () => {
    const { line, output } = splitEngineOutput(engineStartupMessage(log));
    expect(line).toBe('The local engine exited during startup. It said: srv start: error: couldn\'t bind to 127.0.0.1:8080');
    expect(output).toBe(log);
  });

  it('puts the log under Details on the chat\'s error card', () => {
    const c = errorCardCopy('unknown', 'unknown', engineStartupMessage(log), 'local-engine')!;
    expect(c.line).not.toContain('load_backend');
    expect(c.details).toBe(log);
  });

  it('quotes nothing when no line reads like an error', () => {
    expect(splitEngineOutput(engineStartupMessage('hello')).line).toBe('The local engine exited during startup.');
  });
});
