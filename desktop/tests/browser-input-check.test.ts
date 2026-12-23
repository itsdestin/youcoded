// What the computer accepts from the Browser panel before it reaches a real page (main/ipc/browser.ts).
import { describe, it, expect, vi } from 'vitest';
import { IPC } from '../src/shared/backend-contract';

const commandIfAlive = vi.fn();
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../src/main/assistant-browser/browser-electron', () => ({ getBrowserClient: () => ({ commandIfAlive }) }));

const { browserChannels } = await import('../src/main/ipc/browser');
const input = (event: unknown) => (browserChannels.find((c) => c.name === IPC.BROWSER_INPUT)!.handler as any)({ sessionId: 's', event }, {});

describe('pasting into a web page', () => {
  it('sends a long letter whole', () => {
    const text = 'a'.repeat(12_000);
    input({ type: 'text', text });
    expect(commandIfAlive).toHaveBeenCalledWith({ cmd: 'input', sessionId: 's', event: { type: 'text', text } });
  });
});
