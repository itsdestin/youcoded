import { describe, expect, it } from 'vitest';
import { doneFlag, doneUpTo, stillListed } from '../../src/main/mesh/version-done';

const V = 'ab'.repeat(32);
const line = (o: object): Buffer => Buffer.from(`${JSON.stringify(o)}\n`);
const words = line({ type: 'user-message', sessionId: 's', data: { text: 'hi' } });
const notWords = line({ type: 'turn-complete', sessionId: 's', data: { model: 'm' } });
const listed = (flags: Record<string, boolean>, all: Buffer[]) => stillListed(flags, 'native', { version: V, lines: all.length }, async (a, b) => all.slice(a, b));

describe('a version that is dealt with', () => {
  it('the flag name is one the control log accepts', () => expect(doneFlag(V, 999_999_999)).toMatch(/^[A-Za-z0-9_:-]{1,96}$/));
  it('the furthest press wins, and another version\'s press does not count', () => {
    expect(doneUpTo({ [doneFlag(V, 2)]: true, [doneFlag(V, 7)]: true, [doneFlag('cd'.repeat(32), 9)]: true, complete: true }, V)).toBe(7);
    expect(doneUpTo({}, V)).toBeNull();
  });
  it('is hidden until words are written after that line', async () => {
    expect(await listed({}, [words])).toBe(true);
    expect(await listed({ [doneFlag(V, 1)]: true }, [words])).toBe(false);
    expect(await listed({ [doneFlag(V, 1)]: true }, [words, notWords])).toBe(false);
    expect(await listed({ [doneFlag(V, 1)]: true }, [words, notWords, words])).toBe(true);
  });
});
