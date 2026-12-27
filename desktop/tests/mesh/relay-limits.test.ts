// The desktop mirrors the relay's per-connection limits (relay-limits.ts); when the worker's checkout sits beside this one, the mirror must equal the source.
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { RELAY_MAX_HOLDS, RELAY_MAX_MESSAGES, RELAY_RATE_WINDOW_MS } from '../../src/main/mesh/relay-limits';
import { SendBudget } from '../../src/main/mesh/send-budget';

const WORKER = fileURLToPath(new URL('../../../../wecoded-marketplace/worker/src/mesh/protocol.ts', import.meta.url));
describe('the relay limits the desktop plans its sends by', () => {
  it.skipIf(!fs.existsSync(WORKER))('equal the numbers in the relay\'s own protocol file (found beside this checkout)', () => {
    const text = fs.readFileSync(WORKER, 'utf8').replace(/\r/g, '');
    const num = (name: string): number => Number(new RegExp(`export const ${name} = ([0-9_]+);`).exec(text)?.[1]?.replace(/_/g, ''));
    expect(num('RATE_WINDOW_MS')).toBe(RELAY_RATE_WINDOW_MS); expect(num('RATE_MAX_MESSAGES')).toBe(RELAY_MAX_MESSAGES); expect(num('RATE_MAX_HOLDS')).toBe(RELAY_MAX_HOLDS);
  });
  it('a send budget plans for half of them, counts every kind of message, lets bulk work wait, and never refuses a message that cannot wait', () => {
    let t = 0; const b = new SendBudget(() => t);
    expect(b.maxMessages).toBe(RELAY_MAX_MESSAGES / 2); expect(b.maxHolds).toBe(RELAY_MAX_HOLDS / 2);
    for (let i = 0; i < b.maxMessages; i++) expect(b.tryMessage()).toBe(true);
    expect(b.tryMessage(), 'bulk work waits when the share is used').toBe(false); expect(b.retryInMs()).toBeGreaterThan(0);
    b.spend(); expect(b.used().messages, 'an answer that cannot wait is counted past the share').toBe(b.maxMessages + 1);
    t += RELAY_RATE_WINDOW_MS; expect(b.tryHold(), 'room again when the window has passed').toBe(true);
  });
});
