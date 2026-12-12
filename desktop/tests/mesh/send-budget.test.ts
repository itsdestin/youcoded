// The send budget of one relay connection: bulk pieces stop strictly below the line chat work waits for, so chat always has room however long a copy runs.
import { describe, expect, it } from 'vitest';
import { SendBudget } from '../../src/main/mesh/send-budget';
import { RELAY_BULK_MAX, RELAY_MAX_MESSAGES, RELAY_RATE_WINDOW_MS } from '../../src/main/mesh/relay-limits';

describe('the bulk cap', () => {
  it('is exactly 120 messages per window, below the chat line (150) and well below the relay\'s 300', () => {
    let t = 0; const b = new SendBudget(() => t);
    expect(RELAY_BULK_MAX).toBe(120); expect(b.maxMessages).toBe(150); expect(RELAY_MAX_MESSAGES).toBe(300);
    let taken = 0; for (let i = 0; i < 1000; i++) if (b.tryBulk()) taken++;
    expect(taken).toBe(120); expect(b.hasBulkRoom()).toBe(false);
  });
  it('with bulk at its cap, chat still gets exactly the room between the cap and the chat line; never-refused traffic still goes and the total stays under the relay\'s 300', () => {
    let t = 0; const b = new SendBudget(() => t);
    for (let i = 0; i < 1000; i++) b.tryBulk();
    let chat = 0; for (let i = 0; i < 1000; i++) if (b.tryMessage()) chat++;
    expect(chat).toBe(30);
    for (let i = 0; i < 100; i++) b.spend();
    expect(b.used().messages).toBe(250); expect(b.used().messages).toBeLessThan(RELAY_MAX_MESSAGES);
  });
  it('room comes back as the window moves, and bulkRetryInMs says when', () => {
    let t = 0; const b = new SendBudget(() => t);
    for (let i = 0; i < 120; i++) { t += 10; b.tryBulk(); }
    expect(b.tryBulk()).toBe(false);
    const wait = b.bulkRetryInMs(); expect(wait).toBeGreaterThan(0); expect(wait).toBeLessThanOrEqual(RELAY_RATE_WINDOW_MS);
    t += wait; expect(b.tryBulk()).toBe(true);
  });
});
