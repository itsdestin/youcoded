// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { AttachmentChip } from './AttachmentChip';
import { rememberAttachmentPreview, clearAttachmentPreviews } from '../utils/remote-attachment-previews';

afterEach(() => { cleanup(); clearAttachmentPreviews(); });

// Card #194: a picture a phone browser picked previews from the browser's own copy; anything else keeps the old file:// address.
describe('AttachmentChip picture source', () => {
  it('uses the browser copy when the phone picked this picture', () => {
    URL.createObjectURL = vi.fn(() => 'blob:phone-copy'); URL.revokeObjectURL = vi.fn();
    rememberAttachmentPreview('/srv/uploads/cat.png', new Blob(['x'], { type: 'image/png' }));
    const { container } = render(<AttachmentChip path="/srv/uploads/cat.png" onRemove={() => {}} />);
    expect(container.querySelector('img')).toHaveAttribute('src', 'blob:phone-copy');
  });
  it('keeps the file address for a picture nobody remembered (desktop, Android app)', () => {
    const { container } = render(<AttachmentChip path="/home/me/dog.png" onRemove={() => {}} />);
    expect(container.querySelector('img')).toHaveAttribute('src', 'file:///home/me/dog.png');
  });
});

// Card #254: the Android app and test copies cannot open a file:// address, so the card asks the computer for the picture.
describe('AttachmentChip picture the page cannot open', () => {
  afterEach(() => { delete (window as any).claude; });

  it('reads the attached picture and shows it', async () => {
    const readBinary = vi.fn(async () => ({ ok: true, base64: 'UE5H' }));
    (window as any).claude = { artifacts: { readBinary } };
    const { container } = render(<AttachmentChip path="/data/attachments/1/dog.jpg" onRemove={() => {}} />);
    fireEvent.error(container.querySelector('img')!);
    await waitFor(() => expect(container.querySelector('img')).toHaveAttribute('src', 'data:image/jpeg;base64,UE5H'));
    expect(readBinary).toHaveBeenCalledWith('/data/attachments/1/dog.jpg', { raw: true, attachment: true });
  });

  it('shows the file icon when the read is refused, and asks once', async () => {
    const readBinary = vi.fn(async () => ({ ok: false, error: 'not-allowed' }));
    (window as any).claude = { artifacts: { readBinary } };
    const { container, findByTestId } = render(<AttachmentChip path="/home/me/dog.png" onRemove={() => {}} />);
    fireEvent.error(container.querySelector('img')!);
    expect(await findByTestId('glyph-preview')).toBeInTheDocument();
    expect(readBinary).toHaveBeenCalledTimes(1);
  });
});
