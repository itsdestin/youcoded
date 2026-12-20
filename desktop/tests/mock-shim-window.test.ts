// @vitest-environment jsdom
// Parity between the workbench's fake backend and the REAL bridges: every channel the fake
// hand-writes must exist in preload.ts or remote-shim.ts (or be registered MOCK_ONLY), so the
// real renderer cannot drift from what screenshot runs exercise. The fake's own behaviour is
// deliberately not tested here: a break in it shows up when a screenshot run fails.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { HAND_WRITTEN } from '../src/renderer/dev/workbench/mock-shim';
import { MOCK_ONLY } from '../src/renderer/dev/workbench/mock-only';
import { readSource } from './helpers/guard-scope';

describe('mock contract', () => {
  // WHY the channel checks below still read preload.ts and remote-shim.ts as text
  // (Plan B source-grep sweep, 2026-09-16, row "channel parity stays"): they compare
  // the mock's RUN-TIME lists (HAND_WRITTEN, MOCK_ONLY) with what the two real
  // bridges declare — a cross-file check against values built at run time, which no
  // ast-grep rule or type can express. readSource strips Windows line endings first.
  const preload = readSource(join(__dirname, '../src/main/preload.ts'));
  // remote-shim is the OTHER real implementation of window.claude — a handful of
  // channels can exist only there (a remote-only push). "Mirrors something real" has to mean
  // either file, or the mock would be forced to declare a real channel MOCK_ONLY.
  const remoteShim = readSource(join(__dirname, '../src/renderer/remote-shim.ts'));
  const mockOnly = new Set(MOCK_ONLY.map((m) => m.channel));

  // WHY namespace-scoped and not a bare `\blist\s*:` over the whole file: `list:`
  // exists under session, tags, providers, theme and more, so a file-wide regex
  // matches a channel that lives in a DIFFERENT namespace than the one the mock
  // claims. The test would read green while proving nothing — worse than absent,
  // because it is cited as the thing keeping the mock honest.
  //
  // preload.ts's exposed object puts namespaces at indent 2 (`  session: {`) and
  // their members at indent 4, so scoping is a brace scan rather than a guess.
  function namespaceBlock(ns: string): string | null {
    const start = preload.search(new RegExp(`^  ${ns}: \\{`, 'm'));
    if (start < 0) return null;
    const end = preload.indexOf('\n  },', start);
    return end < 0 ? preload.slice(start) : preload.slice(start, end);
  }

  /** `'session.list'` -> is there a `list` inside preload's `session` block?
   *  A dotless path like `'getPlatform'` is a top-level bridge member (indent 2). */
  function existsInPreload(path: string): boolean {
    const parts = path.split('.');
    if (parts.length === 1) {
      return new RegExp(`^  ${parts[0]}\\s*[:(]`, 'm').test(preload);
    }
    const block = namespaceBlock(parts[0]);
    return !!block && new RegExp(`^    ${parts[1]}\\s*[:(]`, 'm').test(block);
  }

  // remote-shim nests its namespaces one level deeper than preload (indent 4, with
  // members at indent 6), so it needs its own brace scan rather than reusing
  // namespaceBlock's indent-2 pattern.
  function remoteShimNamespaceBlock(ns: string): string | null {
    const start = remoteShim.search(new RegExp(`^    ${ns}: \\{`, 'm'));
    if (start < 0) return null;
    const end = remoteShim.indexOf('\n    },', start);
    return end < 0 ? remoteShim.slice(start) : remoteShim.slice(start, end);
  }

  /** `'on.something'` -> is there a `something` inside remote-shim's `on` block?
   *
   *  WHY namespace-scoped and not a bare leaf match (which is what this was until
   *  2026-08-11): a leaf regex reports `permissions.list` as REAL because some
   *  other namespace happens to have a `list:`. That false positive made the
   *  MOCK_ONLY staleness check below fail the moment MOCK_ONLY got its first
   *  entries — the check would have kept firing for any future `*.list` or
   *  `*.remove` channel too. Scoping is strictly stronger; `on.something`, the
   *  one channel that legitimately relies on this fallback, still resolves. */
  function existsInRemoteShim(path: string): boolean {
    const parts = path.split('.');
    if (parts.length === 1) {
      return new RegExp(`\\b${parts[0]}\\s*:`).test(remoteShim);
    }
    const block = remoteShimNamespaceBlock(parts[0]);
    return !!block && new RegExp(`^      ${parts[1]}\\s*[:(]`, 'm').test(block);
  }

  function existsSomewhereReal(path: string): boolean {
    return existsInPreload(path) || existsInRemoteShim(path);
  }

  describe('workbench mock contract', () => {
    // What this protects: the namespace scoping every parity case below relies on.
    // It pins product facts about preload.ts — session.list, the top-level
    // getPlatform and theme.readFile are exposed; memoryCheck lives under
    // `models`, not `session` — and that a channel in the wrong namespace does not
    // resolve. If preload is reformatted so the scan finds nothing, the parity
    // cases would pass vacuously; this fails instead.
    it('the preload scan actually resolves known channels', () => {
      expect(existsInPreload('session.list')).toBe(true);
      expect(existsInPreload('getPlatform')).toBe(true);
      expect(existsInPreload('theme.readFile')).toBe(true);
      expect(existsInPreload('session.thisDoesNotExist')).toBe(false);
      // The bug the scoping exists to catch: `memoryCheck` is real, but it lives
      // in `models`, not `session`. A file-wide regex would call this true.
      expect(existsInPreload('session.memoryCheck')).toBe(false);
      expect(existsInPreload('models.memoryCheck')).toBe(true);
    });

    // What this protects: remote-shim's namespace scoping, which the fallback and
    // MOCK_ONLY staleness cases below rely on. It pins product facts about
    // remote-shim.ts — session.open (both bridges), providers.list and
    // permissions.list are exposed; there is no notifications namespace — so a
    // scan that resolved nothing, or matched a leaf in the wrong namespace, fails
    // here instead of letting those cases pass vacuously.
    it('the remote-shim scan actually resolves known channels', () => {
      expect(existsInRemoteShim('session.open')).toBe(true);
      expect(existsInRemoteShim('providers.list')).toBe(true);
      expect(existsInRemoteShim('on.thisDoesNotExist')).toBe(false);
      // The false positive that scoping exists to kill. This probe used to be
      // `permissions.list` / `permissions.remove`, which stopped proving anything
      // the moment permissions gained a real remote-shim namespace (M5 2a) — a
      // probe has to name something that genuinely does NOT exist. `notifications`
      // has no namespace in the shim, while `list:` and `remove:` are real leaves
      // elsewhere in the file, so an unscoped leaf match would resolve these.
      expect(existsInRemoteShim('notifications.list')).toBe(false);
      expect(existsInRemoteShim('notifications.remove')).toBe(false);
      // ...and permissions, which DID gain one, must now resolve.
      expect(existsInRemoteShim('permissions.list')).toBe(true);
    });

    // The rule that keeps UI-first development honest: a hand-written channel
    // either mirrors something real, or is registered as not-yet-built.
    it('every hand-written channel is real or registered MOCK_ONLY', () => {
      const orphans = HAND_WRITTEN.filter((p) => !mockOnly.has(p) && !existsSomewhereReal(p));
      expect(orphans).toEqual([]);
    });

    // The preload scan is the strict one, so record which channels rely on the
    // looser remote-shim fallback. If this list grows unexpectedly, something is
    // passing on a leaf match that the namespace-scoped scan would have caught.
    it('only the known channels fall back to remote-shim', () => {
      const shimOnly = HAND_WRITTEN.filter((p) => !existsInPreload(p) && existsInRemoteShim(p));
      expect(shimOnly).toEqual([]);
    });

    // A stale registry is worse than none — it would keep claiming a feature is
    // unbuilt after it shipped.
    it('no MOCK_ONLY entry has since gained a real channel', () => {
      expect(MOCK_ONLY.filter((m) => existsSomewhereReal(m.channel))).toEqual([]);
    });

    it('every MOCK_ONLY entry names the feature it belongs to', () => {
      expect(MOCK_ONLY.filter((m) => !m.feature.trim())).toEqual([]);
    });

    // DERIVED from preload.ts rather than hand-listed, because a hand-list is
    // exactly what failed: the mock's top-level members were enumerated from
    // useIpc.ts, which omits getIncognito — and `window.claude?.getIncognito is
    // not a function` took the app down at boot. A new top-level callable in
    // preload now fails this test instead of the workbench.
    it('implements every top-level callable preload exposes', () => {
      const exposed = preload.slice(preload.indexOf("exposeInMainWorld('claude'"));
      // Filter in JS, not with a lookahead: `(?!\{)` after `\s*` backtracks the
      // whitespace to zero-width and then passes, so namespaces match too.
      const topLevel = [...exposed.matchAll(/^ {2}([a-zA-Z_]\w*):(.*)$/gm)]
        .filter(([, , rest]) => !rest.trim().startsWith('{'))
        .map(([, name]) => name);

      // Sanity: if this scan returns nothing the assertion below is vacuous.
      expect(topLevel).toContain('getIncognito');
      expect(topLevel.length).toBeGreaterThanOrEqual(10);

      const written = new Set(HAND_WRITTEN);
      expect(topLevel.filter((m) => !written.has(m))).toEqual([]);
    });
  });
});
