// @vitest-environment jsdom
// "Open in default app" must say so when the computer cannot open the file.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BinaryFallback } from '../src/renderer/components/artifact-views/BinaryFallback';
import { BinaryContent } from '../src/renderer/components/artifact-views/BinaryContent';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { openFile } from '../src/renderer/utils/open-file';

const notices: string[] = [];
const onNotice = (e: Event) => notices.push((e as CustomEvent).detail.message);
const openPath = vi.fn();
const install = () => {
  notices.length = 0;
  window.addEventListener(APP_NOTICE_EVENT, onNotice);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  (window as any).claude = { capabilities: { openInOs: true }, shell: { openPath }, artifacts: { readBinary: vi.fn(async () => ({ ok: false, error: 'not-allowed' })) } };
};
afterEach(() => { cleanup(); window.removeEventListener(APP_NOTICE_EVENT, onNotice); vi.restoreAllMocks(); });

describe('Open buttons', () => {
  it('report a failure answered as text, or as a rejection, and stay quiet on success', async () => {
    install();
    openPath.mockReset().mockResolvedValueOnce('').mockResolvedValueOnce('no app').mockRejectedValueOnce(new Error('gone'));
    openFile('/a');
    openFile('/b');
    openFile('/c');
    await waitFor(() => expect(notices).toEqual(["Couldn't open the file.", "Couldn't open the file."]));
  });

  it('are the ones the viewers draw', async () => {
    install();
    openPath.mockReset().mockResolvedValue('no app');
    render(<BinaryFallback {...({ path: 'a.zip', absolutePath: '/p/a.zip', content: null, isEditable: false } as any)} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open externally' }));
    await waitFor(() => expect(notices).toHaveLength(1));
    cleanup();
    render(<BinaryContent absolutePath="/p/a.png" noun="image">{() => <div />}</BinaryContent>);
    fireEvent.click(await screen.findByRole('button', { name: 'Open in default app' }));
    await waitFor(() => expect(notices).toHaveLength(2));
  });
});
