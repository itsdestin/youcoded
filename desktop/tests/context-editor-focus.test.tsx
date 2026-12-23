// @vitest-environment jsdom
// The shared detail popup (instructions editor, file viewer, past chat) takes the keyboard and hands it back.
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ProjectDetailOverlay } from '../src/renderer/components/project-view/ProjectDetailOverlay';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('the project detail popup', () => {
  it('takes focus on open and returns it on close', async () => {
    const view = (open: boolean) => (
      <EscCloseProvider>
        <button>Instructions row</button>
        {open && <ProjectDetailOverlay title="Project instructions" onClose={() => {}}><p>text</p></ProjectDetailOverlay>}
      </EscCloseProvider>
    );
    const r = render(view(false));
    const row = screen.getByRole('button', { name: 'Instructions row' });
    row.focus(); fireEvent.keyDown(row, { key: 'Enter' });
    r.rerender(view(true));
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    await act(async () => { r.rerender(view(false)); });
    expect(document.activeElement).toBe(row);
  });
});
