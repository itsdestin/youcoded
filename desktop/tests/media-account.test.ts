// Which account pays for a media call (design §2) and the registry lookups.
import { describe, it, expect } from 'vitest';
import { choosePayingRow } from '../src/main/media/account';
import type { ProviderConfig } from '../src/shared/provider-types';

const row = (id: string, enabled = true): ProviderConfig => ({ id, type: 'openai', label: id, enabled, secretRef: 's-' + id });

describe('choosePayingRow', () => {
  it('prefers the row the chat itself runs on', () => {
    expect(choosePayingRow('b', [row('a'), row('b')])?.id).toBe('b');
  });
  it('falls back to the first enabled row of the service', () => {
    expect(choosePayingRow(null, [row('a', false), row('b'), row('c')])?.id).toBe('b');
    expect(choosePayingRow('zzz', [row('a'), row('b')])?.id).toBe('a');
  });
  it('ignores the chat row when it is disabled', () => {
    expect(choosePayingRow('a', [row('a', false), row('b')])?.id).toBe('b');
  });
  it('returns null when no row is usable', () => {
    expect(choosePayingRow('a', [])).toBeNull();
    expect(choosePayingRow(undefined, [row('a', false)])).toBeNull();
  });
});
