// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ModelPicker from '../src/renderer/components/model/ModelPicker';
import { ProviderIcon } from '../src/renderer/components/ProviderIcon';
import { ANTIGRAVITY_BRAND, resolveModelBrand } from '../src/renderer/components/provider-brand';
import { sessionRuntimeLabel } from '../src/renderer/components/header/session-runtime-label';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { BRAND_BASE } from '../src/renderer/themes/theme-engine';

// Every Antigravity row, chip and label wears Antigravity's mark: a claude-* family INSIDE Antigravity is an Antigravity row, exactly as a
// 'Claude Code' row is Claude Code's, and never takes the Claude Code mark.
afterEach(() => { cleanup(); delete (window as any).claude; });

const lv = [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }];
const row = (id: string, label: string) => ({ id, providerId: 'antigravity', label, agy: { status: 'ready', levels: lv } });
function bridge() {
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([row('gemini-4-neon', 'Gemini 4 Neon'), row('claude-opus-5-5', 'Claude Opus 5.5')]) },
    models: { onDownloadProgress: () => () => {} },
    native: { sessionsList: vi.fn().mockResolvedValue([]) },
  };
}

describe('Antigravity brand', () => {
  it('has its own icon key and a --brand-antigravity colour', () => {
    expect(ANTIGRAVITY_BRAND).toMatchObject({ icon: 'antigravity', color: 'var(--brand-antigravity)' });
    const { container } = render(<ProviderIcon icon="antigravity" />);
    expect(container.querySelector('svg[data-provider-icon="antigravity"]')).not.toBeNull();
    expect(container.querySelector('svg')!.getAttribute('fill')).toBe('currentColor');
  });
  it('a model Antigravity ran resolves to Antigravity, claude-* families included, never the Claude Code or Anthropic mark', () => {
    expect(resolveModelBrand('claude-opus-5-5', 'antigravity')).toMatchObject({ icon: 'antigravity', color: 'var(--brand-antigravity)' });
    expect(resolveModelBrand('gemini-4-neon', 'antigravity')?.icon).toBe('antigravity');
    expect(resolveModelBrand('claude-opus-5-5', 'claude-code')?.icon).toBe('claudecode'); // the control: Claude Code keeps its own
  });
  it("the All Sessions label of an Antigravity chat carries the Antigravity mark, whatever model it chose", () => {
    for (const model of [undefined, 'gemini-4-neon', 'claude-opus-5-5']) {
      expect(sessionRuntimeLabel({ provider: 'antigravity', model })).toMatchObject({ runtime: 'Antigravity', icon: 'antigravity', color: 'var(--brand-antigravity)' });
    }
  });
  it('every picker row is marked with the Antigravity mark; none with the Claude Code mark, even Claude Opus', async () => {
    bridge();
    render(<ModelPicker value={null} onSelect={() => {}} includeAntigravity includeClaude />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    for (const name of [/^Gemini 4 Neon/, /^Claude Opus 5\.5/]) {
      const b = await screen.findByRole('button', { name });
      expect(b.querySelector('svg[data-provider-icon="antigravity"]')).not.toBeNull();
      expect(b.querySelector('svg[data-provider-icon="claudecode"]')).toBeNull();
    }
  });
  // The new-chat form and Settings stand on agy's own default (no model chosen): they name the model agy will use, not just "Antigravity".
  it("with no model chosen the closed picker names Antigravity's own default model", async () => {
    bridge();
    (window as any).claude.providers.catalog.mockResolvedValue([row('claude-opus-5-5', 'Claude Opus 5.5'), { ...row('gemini-4-neon', 'Gemini 4 Neon'), agy: { status: 'ready', levels: lv, current: true } }]);
    render(<ModelPicker value={{ runtime: 'antigravity' }} onSelect={() => {}} includeAntigravity includeClaude />);
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Model' }).textContent).toContain('Gemini 4 Neon · Google'));
  });
  it('the colour exists in every theme block of globals.css and in the engine tables (same mechanism as --brand-google)', () => {
    const css = readFileSync(resolve(__dirname, '..', 'src', 'renderer', 'styles', 'globals.css'), 'utf8');
    const count = (name: string) => (css.match(new RegExp(`--brand-${name}:`, 'g')) ?? []).length;
    expect(count('antigravity')).toBe(count('google'));
    expect(BRAND_BASE.light.antigravity).toBeTruthy();
    expect(BRAND_BASE.dark.antigravity).toBeTruthy();
  });
});
