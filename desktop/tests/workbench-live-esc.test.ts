import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { readSource } from './helpers/guard-scope';

describe('live Workbench popup dismissal', () => {
  it('mounts the same Escape stack provider as the app around real popup candidates', () => {
    // useEscClose soft-fails without its provider, which would make every popup look broken.
    const source = readSource(join(__dirname, '..', 'src', 'renderer', 'index.tsx'));
    const live = source.split("if (__view === 'live') {")[1]?.split("// The buddy floater's empty screen")[0];
    expect(live).toContain("import('./hooks/use-esc-close')");
    expect(live).toContain('<EscCloseProvider><LiveCandidate /></EscCloseProvider>');
  });
});
