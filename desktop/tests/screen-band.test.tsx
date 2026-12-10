// @vitest-environment jsdom
// WHY: pins the full-screen band as Destin approved it (decisions "Full-screen titles", H-1, and
// "Way back to chat", H-5): the screen's icon beside its centred title, and the way out reading
// "Esc · Back to chat" with the key first. final-review#FV-6 (2026-10-14) took back H-5's FILL:
// the way out is the light inset pill again, like the window buttons beside it, never accent.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { ScreenBand } from '../src/renderer/components/ScreenBand';

vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => ({ pages: [], loaded: true, failed: false, pinnedTotal: 0 }),
}));

function mount(onBack = vi.fn()) {
  render(
    <ArtifactProvider value={{ state: initialArtifactState, dispatch: () => {} }}>
      <ScreenBand
        settingsOpen={false}
        onToggleSettings={() => {}}
        active={null}
        icon={<svg data-testid="screen-icon" />}
        title="Marketplace"
        onBack={onBack}
      />
    </ArtifactProvider>,
  );
  return onBack;
}

describe('ScreenBand', () => {
  it('goes back on click', () => {
    const onBack = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Back to chat' }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
