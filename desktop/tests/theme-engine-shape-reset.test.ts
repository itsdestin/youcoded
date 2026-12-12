// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { applyThemeToDom } from '../src/renderer/themes/theme-engine';

// WHY: switching to a theme with no shape must drop the previous theme's radii.
const TOKENS = {
  canvas: '#111111', panel: '#222222', inset: '#222222', well: '#111111', accent: '#7C6AF7', 'on-accent': '#FFFFFF',
  fg: '#EEEEEE', 'fg-2': '#CCCCCC', 'fg-dim': '#AAAAAA', 'fg-muted': '#888888', 'fg-faint': '#666666',
  edge: '#999999', 'edge-dim': '#99999980', 'scrollbar-thumb': '#999999', 'scrollbar-hover': '#777777',
};
const theme = (shape?: any) => ({ name: 'T', slug: 't', dark: true, source: 'community', tokens: TOKENS, shape }) as any;

describe('applyThemeToDom shape reset', () => {
  it('removes old radii when the next theme declares no shape', () => {
    const root = document.documentElement;
    applyThemeToDom(theme({ 'radius-lg': '2px', 'radius-2xl': '3px' }));
    expect(root.style.getPropertyValue('--radius-lg')).toBe('2px');
    applyThemeToDom(theme());
    expect(root.style.getPropertyValue('--radius-lg')).toBe('');
    expect(root.style.getPropertyValue('--radius-2xl')).toBe('');
  });
});
