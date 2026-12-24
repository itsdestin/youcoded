// @vitest-environment jsdom
// A Mac-only plugin must not be offered for install elsewhere.
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/renderer/platform', () => ({ useCurrentPlatform: () => 'linux' }));
import { useUnsupportedOn } from '../src/renderer/components/marketplace/unsupported-plugins';

describe('which listings cannot run here', () => {
  it('follows the systems of the connection that installs the plugin', async () => {
    (window as any).claude = { integrations: { list: async () => [
      { slug: 'apple', platforms: ['darwin'], setup: { pluginId: 'apple-services' } },
      { slug: 'google', platforms: ['darwin', 'linux'], setup: { pluginId: 'google-services' } },
    ] } };
    const on = (entry: object) => renderHook(() => useUnsupportedOn(entry as never));
    const apple = on({ id: 'apple-services' });
    await waitFor(() => expect(apple.result.current).toBe('macOS'));
    const part = on({ id: 'calendar', catalog: { partOf: { id: 'apple-services' } } });
    await waitFor(() => expect(part.result.current).toBe('macOS'));
    expect(on({ id: 'google-services' }).result.current).toBeNull();
    expect(on({ id: 'anything-else' }).result.current).toBeNull();
  });
});
