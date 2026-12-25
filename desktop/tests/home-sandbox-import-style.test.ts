import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';
// Two probes that differ ONLY in import style. Kept as fixtures rather than
// inline, because the behaviour being pinned IS the module-level import.
import { homedirViaNamespaceImport } from './fixtures/homedir-namespace-import';
import { homedirViaDefaultImport } from './fixtures/homedir-default-import';

/**
 * A test's `vi.spyOn(os, 'homedir')` reaches a module that used a DEFAULT import of os, NOT a namespace import: that
 * module keeps resolving to the suite's HOME sandbox and the test measures a directory it never wrote to.
 * If the namespace probe ever sees the spy, the trap is gone: delete this file.
 */
describe('vi.spyOn(os, "homedir") reaches default imports, not namespace imports', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('a default import sees the spy', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/fixture-home');
    expect(homedirViaDefaultImport()).toBe('/fixture-home');
  });

  it('a namespace import does NOT — it keeps the suite sandbox', () => {
    const sandbox = os.homedir();
    vi.spyOn(os, 'homedir').mockReturnValue('/fixture-home');
    expect(homedirViaNamespaceImport()).not.toBe('/fixture-home');
    expect(homedirViaNamespaceImport()).toBe(sandbox);
  });

  it('and the sandbox is still the sandbox — this is never a route to the real home', () => {
    expect(homedirViaNamespaceImport()).toBe(process.env.YOUCODED_TEST_HOME);
  });
});
