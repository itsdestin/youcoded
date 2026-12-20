// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { ZoomPill } from '../src/renderer/components/ui/ZoomPill';

afterEach(cleanup);

const base = {
  percent: 100,
  canZoomIn: true,
  canZoomOut: true,
  onZoomIn: vi.fn(),
  onZoomOut: vi.fn(),
  onReset: vi.fn(),
};

describe('ZoomPill', () => {
  it('gives every control an accessible name', () => {
    render(<ZoomPill {...base} loupe={{ on: false, onToggle: vi.fn() }} />);
    expect(screen.getByRole('button', { name: /zoom out/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /zoom in/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /magnif/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /fit/i })).toBeTruthy();
  });

  it('disables zoom controls when they cannot zoom further', () => {
    render(<ZoomPill {...base} canZoomOut={false} canZoomIn={false} />);
    expect(screen.getByRole('button', { name: /zoom out/i }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: /zoom in/i }).hasAttribute('disabled')).toBe(true);
    // A disabled control carries some reason in its hint (never just greyed out), even with none supplied.
    expect(screen.getByRole('button', { name: /zoom out/i }).getAttribute('data-hint')).toBeTruthy();
    expect(screen.getByRole('button', { name: /zoom in/i }).getAttribute('data-hint')).toBeTruthy();
  });

  it('omits the magnifier entirely when no loupe is offered', () => {
    render(<ZoomPill {...base} loupe={null} />);
    expect(screen.queryByRole('button', { name: /magnif/i })).toBeNull();
  });

  it('reports loupe state with aria-pressed', () => {
    const onToggle = vi.fn();
    render(<ZoomPill {...base} loupe={{ on: true, onToggle }} />);
    const btn = screen.getByRole('button', { name: /magnif/i });
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(btn);
    expect(onToggle).toHaveBeenCalled();
  });

  it('the percentage is the reset control', () => {
    const onReset = vi.fn();
    render(<ZoomPill {...base} percent={240} onReset={onReset} />);
    const label = screen.getByRole('button', { name: /fit/i });
    expect(label.textContent).toContain('240');
    fireEvent.click(label);
    expect(onReset).toHaveBeenCalled();
  });
});
