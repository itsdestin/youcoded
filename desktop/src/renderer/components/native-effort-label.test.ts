import { describe, it, expect } from 'vitest';
import { nativeEffortLabel } from './native-effort-label';

describe('the status bar names a built-in chat\'s thinking level', () => {
  it('reads Off as "Thinking off" and a plain switch left on as "Thinking on"', () => {
    expect(nativeEffortLabel('off')).toBe('Thinking off');
    expect(nativeEffortLabel('auto')).toBe('Thinking on');
  });
  it('names each level as the picker does', () => {
    expect(nativeEffortLabel('minimal')).toBe('Minimal effort');
    expect(nativeEffortLabel('high')).toBe('High effort');
    expect(nativeEffortLabel('xhigh')).toBe('XHigh effort');
    expect(nativeEffortLabel('max')).toBe('Max effort');
  });
});
