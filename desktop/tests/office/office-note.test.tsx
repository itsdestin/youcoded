// @vitest-environment jsdom
// A failed print or copy that names no cause offers Report bug and Diagnose; one that names its
// cause only needs dismissing.
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const popup = vi.fn((_p: unknown) => null);
vi.mock('../../src/renderer/components/development/BugReportPopup', () => ({ BugReportPopup: (p: unknown) => popup(p) }));
import { OfficeNote } from '../../src/renderer/components/office/OfficeNote';

afterEach(() => { cleanup(); popup.mockClear(); });

const failed = (note: string) => render(<OfficeNote path="/a.docx" state={{ phase: 'saved', note, noteFailed: true }} />);

describe('a failed Office print or copy', () => {
  it.each([
    "Office couldn't print this document.",
    "Office couldn't get this document ready to print.",
    "Office couldn't save this file.",
    "Office couldn't finish that.",
    "Office couldn't recover the unsaved changes.",
  ])('offers Report bug and Diagnose when the cause is unknown: %s', (note) => {
    failed(note);
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Diagnose with the assistant' }));
    expect(popup).toHaveBeenLastCalledWith(expect.objectContaining({ open: true, context: { surface: 'Office', error: note, diagnose: true } }));
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('only offers Dismiss when the reason is named', () => {
    failed("The disk is full, so Office couldn't save this file.");
    expect(screen.queryByRole('button', { name: 'Report bug' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });
});
