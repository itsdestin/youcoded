// @vitest-environment jsdom
// The date line under a past chat: once it reads as a date alone, hovering gives the time too.
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { SessionCardMeta } from '../src/renderer/components/SessionCardDetails';
import { formatFullDateTime, formatRelativeTime } from '../src/renderer/utils/format-time';

afterEach(cleanup);

const DAY = 86_400_000;
const meta = (lastModified: number) => render(
  <SessionCardMeta showProject={false} session={{ sessionId: 's', name: 'n', projectSlug: 'p', projectPath: '/p', lastModified, size: 1 } as never} />,
);
const hover = (when: number) => fireEvent.pointerEnter(screen.getByText(formatRelativeTime(when)), { pointerType: 'mouse' });

describe('a past chat card', () => {
  it('gives the exact date and time on hover once it is over a week old', async () => {
    const when = Date.now() - 10 * DAY;
    meta(when);
    hover(when);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(formatFullDateTime(when));
  });

  it('adds no hover hint to a recent chat', () => {
    const when = Date.now() - 2 * DAY;
    meta(when);
    expect(screen.getByText(formatRelativeTime(when))).not.toHaveAttribute('aria-describedby');
    hover(when);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
