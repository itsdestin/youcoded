// @vitest-environment jsdom
// A run left unfinished (New game, Back, closing Games) still counts its score.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const h = vi.hoisted(() => ({ score: 500, over: false }));
vi.mock('../src/renderer/components/game/twenty-forty-eight', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/renderer/components/game/twenty-forty-eight')>();
  return { ...real, createGame: (rng: any) => ({ ...real.createGame(rng), over: h.over, score: h.score }) };
});
vi.mock('../src/renderer/components/game/flappy-engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/renderer/components/game/flappy-engine')>();
  return { ...real, step: (s: any) => ({ ...s, status: 'flying', score: 3 }) };
});
vi.mock('../src/renderer/state/theme-context', () => ({ useTheme: () => ({ reducedEffects: true }) }));

import TwentyFortyEightGame from '../src/renderer/components/game/TwentyFortyEightGame';
import FlappyGame from '../src/renderer/components/game/FlappyGame';

beforeEach(() => {
  h.score = 500; h.over = false;
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 0) as unknown as number);
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('2048 abandoned', () => {
  it('reports the score on New game', () => {
    const onEnd = vi.fn();
    render(<TwentyFortyEightGame onEnd={onEnd} />);
    h.score = 0;
    fireEvent.click(screen.getByRole('button', { name: 'New game' }));
    expect(onEnd.mock.calls).toEqual([[500]]);
  });

  it('reports it on leaving', () => {
    const onEnd = vi.fn();
    render(<TwentyFortyEightGame onEnd={onEnd} />).unmount();
    expect(onEnd.mock.calls).toEqual([[500]]);
  });

  it('reports a finished run once, however it is left', () => {
    h.over = true;
    const onEnd = vi.fn();
    const u = render(<TwentyFortyEightGame onEnd={onEnd} />);
    u.unmount();
    expect(onEnd.mock.calls).toEqual([[500]]);
  });

  it('says nothing about an untouched board', () => {
    h.score = 0;
    const onEnd = vi.fn();
    render(<TwentyFortyEightGame onEnd={onEnd} />).unmount();
    expect(onEnd).not.toHaveBeenCalled();
  });
});

describe('Flappy abandoned', () => {
  it('reports the pipes on New run', async () => {
    const onEnd = vi.fn();
    render(<FlappyGame onEnd={onEnd} />);
    await screen.findByText('3 pipes cleared.');
    fireEvent.click(screen.getByRole('button', { name: 'New run' }));
    expect(onEnd.mock.calls).toEqual([[3]]);
  });

  it('reports them on leaving', async () => {
    const onEnd = vi.fn();
    const u = render(<FlappyGame onEnd={onEnd} />);
    await screen.findByText('3 pipes cleared.');
    u.unmount();
    expect(onEnd.mock.calls).toEqual([[3]]);
  });
});
