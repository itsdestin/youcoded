// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { EscCloseProvider, useEscClose } from '../../hooks/use-esc-close';
import { HtmlView } from './HtmlView';

vi.mock('./html-inline-assets', () => ({ inlineLocalAssets: async (c: string) => c }));

function Host({ onClose }: { onClose: () => void }) {
  useEscClose(true, onClose);
  return <HtmlView content="<p>hi</p>" absolutePath="/x.html" {...({} as any)} />;
}

// Escape pressed inside the preview page reaches the app only as a message from that frame.
describe('HtmlView Escape', () => {
  it('closes the viewer when the preview frame reports Escape, and ignores other senders', async () => {
    const onClose = vi.fn();
    const { container } = render(<EscCloseProvider><Host onClose={onClose} /></EscCloseProvider>);
    const frame = await waitFor(() => { const f = container.querySelector('iframe'); if (!f) throw new Error('no frame'); return f; });
    act(() => { window.dispatchEvent(new MessageEvent('message', { data: { ycHtmlPreviewEsc: 1 }, source: window })); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { window.dispatchEvent(new MessageEvent('message', { data: { ycHtmlPreviewEsc: 1 }, source: frame.contentWindow })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
