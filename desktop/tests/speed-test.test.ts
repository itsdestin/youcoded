import { describe, it, expect } from 'vitest';
import { wholeModelBytes } from '../src/main/engine/speed-test';

describe('wholeModelBytes', () => {
  it('gives no figure for a model on a graphics chip, however large resident memory is', () => {
    expect(wholeModelBytes(220e6, 214e6, true)).toBeNull();
  });
  it('gives the figure on the processor only when it can be the whole model', () => {
    expect(wholeModelBytes(220e6, 214e6, false)).toBe(220e6);
    expect(wholeModelBytes(100e6, 214e6, false)).toBeNull();
  });
});
