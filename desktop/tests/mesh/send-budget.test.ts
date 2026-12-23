// The send budget of one relay connection: bulk pieces stop strictly below the line chat work waits for, so chat always has room however long a copy runs.
import { describe, expect, it } from 'vitest';
import { SendBudget } from '../../src/main/mesh/send-budget';
import { RELAY_ACK_MAX, RELAY_BULK_FLOOR, RELAY_BULK_MAX, RELAY_HOLD_FLOOR, RELAY_MAX_MESSAGES, RELAY_NEWS_FLOOR, RELAY_RATE_WINDOW_MS } from '../../src/main/mesh/relay-limits';

describe('the bulk cap', () => {
  it('is exactly 120 messages per window, below the chat line (150) and well below the relay\'s 300', () => {
    let t = 0; const b = new SendBudget(() => t);
    expect(RELAY_BULK_MAX).toBe(120); expect(b.maxMessages).toBe(150); expect(RELAY_MAX_MESSAGES).toBe(300);
    let taken = 0; for (let i = 0; i < 1000; i++) if (b.tryBulk()) taken++;
    expect(taken).toBe(120); expect(b.hasBulkRoom()).toBe(false);
  });
  it('news of who has a chat still goes when the share is used up, a few per window, and the total stays under the relay\'s 300', () => {
    let t = 0; const b = new SendBudget(() => t);
    while (b.tryMessage());
    let news = 0; for (let i = 0; i < 1000; i++) if (b.tryNews()) news++;
    expect(news).toBe(RELAY_NEWS_FLOOR); expect(150 + RELAY_ACK_MAX + RELAY_NEWS_FLOOR).toBeLessThan(RELAY_MAX_MESSAGES);
    t = RELAY_RATE_WINDOW_MS; expect(b.tryNews()).toBe(true);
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

describe('everything one connection sends, together', () => {
  it('a write that nobody reserved room for (a ping, the sign-in) is counted at the socket; one that follows a reservation is not counted twice', () => {
    const t = 0; const b = new SendBudget(() => t);
    expect(b.tryBulk()).toBe(true); b.noteWrite();          // the write of that piece
    expect(b.used().messages).toBe(1);
    b.noteWrite(); b.noteWrite();                           // two pings: nobody reserved room
    expect(b.used().messages).toBe(3);
  });
  it('progress answers have one shared limit of 60 per window, however many copies arrive', () => {
    let t = 0; const b = new SendBudget(() => t);
    let taken = 0; for (let i = 0; i < 500; i++) if (b.tryAck()) taken++;
    expect(taken).toBe(RELAY_ACK_MAX); expect(b.ackRetryInMs()).toBeGreaterThan(20);
    t += RELAY_RATE_WINDOW_MS; expect(b.tryAck()).toBe(true);
  });
  it('two peers chatting flat out, a copy going out flat out, four copies coming in and the relay\'s pings: the count at every single send stays under 300 for 60 virtual seconds', () => {
    let t = 0; const b = new SendBudget(() => t); let peak = 0; const sample = (): void => { peak = Math.max(peak, b.used().messages); };
    for (t = 0; t < 60_000; t += 20) {
      // two peers' chat, asking for room at every turn the way the senders do: a hold, and a batch message
      for (let peer = 0; peer < 2; peer++) { if (b.tryHold()) { b.noteWrite(); sample(); } if (b.tryMessage()) { b.noteWrite(); sample(); } }
      // the copy going out (bulk pieces)
      if (b.tryBulk()) { b.noteWrite(); sample(); }
      // four copies coming in: each piece (about 12 a second each) wants an answer, the limit is shared
      for (let copy = 0; copy < 4; copy++) if (t % 80 === copy * 20 && b.tryAck()) { b.noteWrite(); sample(); }
      // what is never refused: the relay ping every 20 s, an answer to a request every second, the done/refusal answers of the copies
      if (t % 20_000 === 0) { b.noteWrite(); sample(); }
      if (t % 1_000 === 0) { b.spend(); b.noteWrite(); sample(); }
    }
    expect(peak).toBeLessThan(RELAY_MAX_MESSAGES);
    expect(peak).toBeLessThanOrEqual(RELAY_BULK_MAX + 30 + RELAY_ACK_MAX + 30);   // the arithmetic in relay-limits.ts: gated 150, answers 60, the rest well under 90
  });

  it('still sends a few file pieces per window while other messages never let up', () => {
    let t = 0; const b = new SendBudget(() => t);
    let pieces = 0; let peak = 0;
    for (let i = 0; i < 6000; i++) { // one minute with 20 messages a second that are sent no matter what
      t += 10; if (i % 5 === 0) { b.spend(); b.noteWrite(); }
      if (b.tryBulk()) { b.noteWrite(); if (t > 20_000) pieces++; }
      if (t > 20_000) peak = Math.max(peak, b.used().messages);
    }
    expect(pieces).toBeGreaterThanOrEqual(3 * RELAY_BULK_FLOOR);
    expect(b.bulkRetryInMs()).toBeLessThanOrEqual(RELAY_RATE_WINDOW_MS);
    expect(peak).toBeLessThanOrEqual(200 + RELAY_BULK_FLOOR);
  });

  it('still sends a few stored messages per window while live ones fill it', () => {
    let t = 0; const b = new SendBudget(() => t);
    let holds = 0;
    for (let i = 0; i < 6000; i++) { // one minute with 20 live messages a second
      t += 10; if (i % 5 === 0) { b.spend(); b.noteWrite(); }
      if (b.tryHold()) { b.noteWrite(); if (t > 20_000) holds++; }
    }
    expect(holds).toBeGreaterThanOrEqual(3 * RELAY_HOLD_FLOOR);
    expect(holds).toBeLessThanOrEqual(5 * RELAY_HOLD_FLOOR);
    for (let i = 0; i < 20; i++) b.tryHold();
    expect(b.retryInMs(true)).toBeLessThanOrEqual(RELAY_RATE_WINDOW_MS + 1);
  });
});
