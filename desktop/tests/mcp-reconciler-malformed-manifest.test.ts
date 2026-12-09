import { describe, it, expect } from 'vitest';
import { applyManifestEntries, removeManifestEntries, parseManifestEntries, platformMatches } from '../src/main/mcp-reconciler';

// WHY: one plugin's badly shaped manifest must not break tool setup or uninstall for everyone.
describe('malformed plugin manifests', () => {
  it('non-array servers (object / string) yield no entries', () => {
    expect(parseManifestEntries({ servers: { name: 'x' } })).toEqual([]);
    expect(parseManifestEntries({ servers: 'x' })).toEqual([]);
    expect(parseManifestEntries(null)).toEqual([]);
  });
  it('scan survives string args, numeric platform, bad entries and still adds good ones', () => {
    const servers: Record<string, unknown> = {};
    const entries: any[] = [
      { name: 'a', auto: true, command: 'x', args: '--flag' },
      { name: 'b', auto: true, command: 'x', platform: 5 },
      { name: 7, auto: true, command: 'x' },
      'junk',
      { name: 'good', auto: true, command: 'x', args: ['1'] },
    ];
    expect(() => applyManifestEntries(servers, [{ entries, pluginRoot: '/r' }], { platform: 'linux', isWindows: false })).not.toThrow();
    expect(servers.good).toBeTruthy();
    expect(servers.b).toBeUndefined();
  });
  it('platformMatches tolerates non-string platform', () => {
    expect(() => platformMatches({ platform: 5 as any }, 'linux')).not.toThrow();
  });
  it('uninstall tolerates non-array entries', () => {
    expect(removeManifestEntries({ keep: {} }, { entries: { a: 1 } as any, pluginRoot: '/r' })).toEqual([]);
  });
});
