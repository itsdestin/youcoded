// @vitest-environment jsdom
// A file a viewer cannot read is never a dead end, and a locked PDF says it is locked.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const failWith = vi.hoisted(() => ({ error: null as unknown }));
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({ promise: Promise.reject(failWith.error), destroy: () => Promise.resolve() }),
}));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'w.js' }));

const openPath = vi.fn().mockResolvedValue('');
const open = async (error: unknown) => {
  failWith.error = error;
  (window as any).claude = {
    capabilities: { openInOs: true }, shell: { openPath },
    artifacts: { readBinary: vi.fn(async () => ({ ok: true, bytes: new Uint8Array([1]) })) },
  };
  const { PdfView } = await import('../src/renderer/components/artifact-views/PdfView');
  render(<PdfView path="a.pdf" absolutePath="/p/a.pdf" content="" isEditable={false} />);
};
afterEach(() => { cleanup(); openPath.mockClear(); delete (window as any).claude; });

describe('a PDF the viewer cannot read', () => {
  it('says it is password-protected, and opens it in the computer’s own app', async () => {
    await open(Object.assign(new Error('No password given'), { name: 'PasswordException' }));
    expect(await screen.findByText('This PDF is password-protected.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open in default app' }));
    expect(openPath).toHaveBeenCalledWith('/p/a.pdf');
  });

  it('with no known cause guesses none, and offers a report and the way out', async () => {
    await open(new Error('Invalid PDF structure'));
    const box = await screen.findByRole('alert');
    expect(box).toHaveTextContent('Couldn’t open this PDF');
    expect(box).not.toHaveTextContent(/password/i);
    for (const name of ['Report bug', 'Diagnose', 'Open in default app']) {
      expect(screen.getByRole('button', { name: new RegExp(name) })).toBeInTheDocument();
    }
  });
});
