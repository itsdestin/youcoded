/**
 * A file link that could not be opened says why — never "the file wasn't found".
 *
 * Error inventory 2026-09-10, false message 8. openFilepath's `failed()` always said
 * "Couldn't open X — the file wasn't found in this project." It fired in four places,
 * and NONE of them checks whether the file exists:
 *   · the conversation's folder is unknown (nothing to search),
 *   · the path starts with ~ (buildArtifactifyArgs returns null for exactly that),
 *   · the file was recorded but the refreshed list did not show it,
 *   · a bridge call threw — no search result at all.
 * Each now gets the sentence that is true for it. open-filepath.test.ts pins the action
 * ORDER for the same branches; this pins that each cause gets its own TRUE message (facts, not exact sentences).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { openFilepath } from '../src/renderer/hooks/useOpenFilepath';
import type { ArtifactState } from '../src/renderer/state/artifact-tracker';
import type { ArtifactAction } from '../src/renderer/state/artifact-actions';

function makeCtx(state: Partial<ArtifactState>) {
  const dispatched: ArtifactAction[] = [];
  return {
    ctx: { state: { sessionArtifacts: {}, sessionCwd: {}, ...state } as ArtifactState, dispatch: (a: ArtifactAction) => dispatched.push(a) },
    dispatched,
  };
}

function installArtifacts(stubs: Partial<Record<'listProject' | 'listAllFiles' | 'listSession' | 'appendVersion', (...a: any[]) => Promise<any>>>) {
  (globalThis as any).window = {
    ...(globalThis as any).window,
    claude: {
      artifacts: {
        listProject: vi.fn(stubs.listProject ?? (async () => ({ ok: true, artifacts: [] }))),
        listAllFiles: vi.fn(stubs.listAllFiles ?? (async () => ({ ok: true, files: [] }))),
        listSession: vi.fn(stubs.listSession ?? (async () => ({ ok: true, artifacts: [] }))),
        appendVersion: vi.fn(stubs.appendVersion ?? (async () => ({ ok: true }))),
      },
    },
  };
}

const failure = (dispatched: ArtifactAction[]) =>
  (dispatched.find((a) => a.type === 'PILL_RESOLVE_FAILED') as { message?: string } | undefined)?.message ?? '';

// WHY scenarios as functions: each test (and the "all differ" test) computes its own message, so no test depends on another having run.
const scenarios = {
  async unknownFolder() {
    installArtifacts({});
    const { ctx, dispatched } = makeCtx({ sessionCwd: {} });
    await openFilepath(ctx, 's1', 'notes.md');
    return failure(dispatched);
  },
  async tilde() {
    installArtifacts({});
    const { ctx, dispatched } = makeCtx({ sessionCwd: { s1: '/proj' } });
    await openFilepath(ctx, 's1', '~/notes.md');
    return failure(dispatched);
  },
  async threw() {
    installArtifacts({
      listProject: async () => { throw new Error("Error invoking remote method 'artifacts:list-project': Error: EACCES: permission denied, open '/proj/.youcoded/artifacts.json'"); },
    });
    const { ctx, dispatched } = makeCtx({ sessionCwd: { s1: '/proj' } });
    await openFilepath(ctx, 's1', '/proj/notes.md');
    return failure(dispatched);
  },
  async orphan() {
    installArtifacts({ listSession: async () => ({ ok: true, artifacts: [] }) });
    const { ctx, dispatched } = makeCtx({ sessionCwd: { s1: '/proj' } });
    await openFilepath(ctx, 's1', '/proj/orphan.md');
    return failure(dispatched);
  },
};

// installArtifacts replaces window; put the original back so no other test in the worker sees the stub.
let originalWindow: unknown;
beforeEach(() => { originalWindow = (globalThis as any).window; });
afterEach(() => {
  if (originalWindow === undefined) delete (globalThis as any).window; else (globalThis as any).window = originalWindow;
});

describe('openFilepath — the failure sentence matches what actually happened', () => {
  it('a conversation whose folder is unknown says that, not "wasn\'t found"', async () => {
    const m = await scenarios.unknownFolder();
    expect(m).toContain('notes.md');
    expect(m).not.toMatch(/wasn.t found/i);
  });

  it('a path starting with ~ says that, not "wasn\'t found"', async () => {
    const m = await scenarios.tilde();
    expect(m).toContain('notes.md');
    expect(m).toMatch(/~/);
    expect(m).not.toMatch(/wasn.t found/i);
  });

  it('a lookup that threw names the reason, without the transport wrapper', async () => {
    const m = await scenarios.threw();
    expect(m).toContain('notes.md');
    expect(m).toContain('EACCES: permission denied');
    expect(m).not.toMatch(/Error invoking remote method/);
    expect(m).not.toMatch(/wasn.t found/i);
  });

  it('a file recorded but not listed back claims nothing beyond "couldn\'t open"', async () => {
    const m = await scenarios.orphan();
    expect(m).toContain('orphan.md');
    expect(m).not.toMatch(/wasn.t found/i);
  });

  // WHY: one shared sentence for every cause was the original bug; each cause must read differently.
  it('every cause gives a different message', async () => {
    const all = [await scenarios.unknownFolder(), await scenarios.tilde(), await scenarios.threw(), await scenarios.orphan()];
    expect(all.every((m) => m.length > 0)).toBe(true);
    expect(new Set(all).size).toBe(4);
  });
});
