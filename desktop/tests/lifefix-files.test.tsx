// @vitest-environment jsdom
// A file opened from chat but not yet recorded is not "missing", and a narrow-pane watcher follows a swapped element.
import React, { useRef } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, renderHook, cleanup, waitFor, act } from '@testing-library/react';
import { useArtifactCount } from '../src/renderer/hooks/useArtifactCount';
import { __resetMissingArtifactsCache } from '../src/renderer/hooks/useMissingArtifacts';
import { ArtifactContext } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { useNarrowByRef } from '../src/renderer/hooks/use-container-narrow';

afterEach(() => { cleanup(); __resetMissingArtifactsCache(); vi.unstubAllGlobals(); });

describe('useArtifactCount', () => {
  it('counts a file opened from chat that has no record yet, and never asks whether it is missing', async () => {
    // Main answers "missing" for any id it has no record of.
    const checkExistence = vi.fn(async (_r: string, ids: string[]) => ({ ok: true, missingIds: ids.filter((i) => i !== 'rec') }));
    (window as any).claude = { artifacts: { checkExistence } };
    const file = (id: string, extra = {}) => ({ id, path: id, kind: 'internal', status: 'active', versions: [], ...extra });
    const state = { ...initialArtifactState, sessionArtifacts: { s: [file('rec'), file('Downloads/resume.docx', { discovered: true })] } };
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <ArtifactContext.Provider value={{ state: state as any, dispatch: vi.fn() }}>{children}</ArtifactContext.Provider>
    );
    const { result } = renderHook(() => useArtifactCount('s', '/p'), { wrapper });
    await waitFor(() => expect(checkExistence).toHaveBeenCalled());
    await act(async () => {});
    expect(checkExistence.mock.calls.flatMap((c) => c[1])).toEqual(['rec']);
    expect(result.current).toBe(2);
  });
});

describe('useNarrowByRef', () => {
  it('measures the new element after the host swaps it (loading state, then the viewer again)', () => {
    const widths = new Map<Element, number>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private cb: (e: any[]) => void) {}
      observe(el: Element) { this.cb([{ contentRect: { width: widths.get(el) ?? Number((el as HTMLElement).dataset.w) } }]); }
      disconnect() {}
    });
    let narrow = false;
    function Host({ phase }: { phase: 'wide' | 'loading' | 'thin' }) {
      const ref = useRef<HTMLDivElement>(null);
      narrow = useNarrowByRef(ref, 640);
      if (phase === 'loading') return <p>loading</p>;
      return <div key={phase} ref={ref} data-w={phase === 'wide' ? 900 : 300} />;
    }
    const { rerender } = render(<Host phase="wide" />);
    expect(narrow).toBe(false);
    rerender(<Host phase="loading" />);
    rerender(<Host phase="thin" />);
    expect(narrow).toBe(true);
    rerender(<Host phase="loading" />);
    rerender(<Host phase="wide" />);
    expect(narrow).toBe(false);
  });
});
