// Command cards collapse progress-bar redraws ("\r") to their last state. Windows line endings must not count
// as a redraw: every line of such output used to come out blank.
import { describe, it, expect } from 'vitest';
import { stripCarriageReturns } from '../src/renderer/components/tool-views/CommandView';

describe('command output carriage returns', () => {
  it('keeps every line of Windows-style output', () => {
    expect(stripCarriageReturns('HTTP/2 200\r\ncontent-type: text/html\r\n\r\n')).toBe('HTTP/2 200\ncontent-type: text/html\n\n');
  });
  it('still shows only the last state of a redrawn progress line', () => {
    expect(stripCarriageReturns('10%\r50%\r100%\ndone 1%\rdone 100%\r\n')).toBe('100%\ndone 100%\n');
  });
});
