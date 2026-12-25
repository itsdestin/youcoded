// @vitest-environment jsdom
// Where the two sides of the remote-access join met: remote parity tells a paired screen it may write, while other
// controls gated on that same word open channels a paired screen is still refused.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { authOkMessage } from '../src/main/remote-server';
import { DEVICE_TABLE } from '../src/shared/device-table';
import { setConnectionMode } from '../src/renderer/platform';
import { AttachmentChip } from '../src/renderer/components/AttachmentChip';
import AssistantStylesSection from '../src/renderer/components/AssistantStylesSection';

afterEach(() => { cleanup(); setConnectionMode('local'); delete (window as any).claude; });

const paired = () => authOkMessage({ deviceId: 'd' }).capabilities as Record<string, unknown>;

it('a paired screen is never told it can do what the device table says it cannot', () => {
  // The older table test reads the static defaults; the sign-in overrides them, so it is the sign-in that is judged.
  const wrong = DEVICE_TABLE.filter((r) => r.capability && paired()[r.capability] === true && r.doors.remote !== 'works').map((r) => r.id);
  expect(wrong).toEqual([]);
});

it('a paired screen is not offered making or changing assistants', async () => {
  setConnectionMode('remote');
  (window as any).claude = { capabilities: paired(), assistants: { list: async () => ({ assistants: [], skipped: [] }) } };
  const view = render(<AssistantStylesSection />);
  await view.findByText(/on your computer/);
  expect(view.queryByRole('button', { name: 'New assistant' })).toBeNull();
});

describe('the picture of a file chosen on the computer', () => {
  it('is asked for as any file, since it is in no attachment folder', async () => {
    setConnectionMode('remote');
    const readBinary = vi.fn(async () => ({ ok: true, base64: 'UE5H' }));
    (window as any).claude = { artifacts: { readBinary } };
    const { container } = render(<AttachmentChip path="/home/me/Pictures/dog.png" onRemove={() => {}} />);
    fireEvent.error(container.querySelector('img')!);
    await waitFor(() => expect(container.querySelector('img')).toHaveAttribute('src', 'data:image/png;base64,UE5H'));
    expect(readBinary).toHaveBeenCalledWith('/home/me/Pictures/dog.png', { raw: true });
  });
});
