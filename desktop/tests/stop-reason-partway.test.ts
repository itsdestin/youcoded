import { describe, it, expect } from 'vitest';
import { canKeepGoing } from '../src/renderer/state/chat-types';

describe('a reply the provider ended with an error flag', () => {
  it('offers Keep going', () => { expect(canKeepGoing('error')).toBe(true); });
});
