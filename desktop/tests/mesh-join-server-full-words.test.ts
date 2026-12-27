import { describe, it, expect } from 'vitest';
import { failureWords } from '../src/renderer/components/mesh/mesh-words';

// A full server is mentioned only where it blocks a resume: that failure has words of its own, never "something went wrong".
describe('a resume blocked by a full server', () => {
  it('has its own sentence, naming the device when it is known', () => {
    const named = failureWords({ reason: 'server-full' }, 'Laptop');
    expect('message' in named && named.message.includes('Laptop')).toBe(true);
    expect('message' in failureWords({ reason: 'server-full' })).toBe(true);
  });
});
