// @vitest-environment jsdom
// The rows for other devices' projects are asked again the moment a device comes or goes, and when the list opens.
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAwayProjects } from '../src/renderer/state/away-projects';

afterEach(cleanup);
it('asks at once when the list opens and when a device comes or goes', async () => {
  let changed = (): void => {};
  const otherProjects = vi.fn(async () => []);
  (window as any).claude = { mesh: { otherProjects, onNoticesChanged: (cb: () => void) => { changed = cb; return () => undefined; } } };
  const view = renderHook(({ poll }) => useAwayProjects(true, poll, 0), { initialProps: { poll: false } });
  await act(async () => {});
  const before = otherProjects.mock.calls.length;
  view.rerender({ poll: true });
  expect(otherProjects).toHaveBeenCalledTimes(before + 1);
  await act(async () => { changed(); });
  expect(otherProjects).toHaveBeenCalledTimes(before + 2);
});
