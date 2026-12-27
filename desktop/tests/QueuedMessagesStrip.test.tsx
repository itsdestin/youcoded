// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import QueuedMessagesStrip from '../src/renderer/components/QueuedMessagesStrip';

describe('QueuedMessagesStrip', () => {
  it('dismisses an unconfirmed row directly without a confirmation or resend', () => {
    const onCancel = vi.fn(); const onSendNow = vi.fn();
    render(<QueuedMessagesStrip queuedMessages={[{ queueId: 'a', content: 'unknown delivery', timestamp: 0, status: 'uncertain' }]} onCancel={onCancel} onSendNow={onSendNow} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss without resending' }));
    expect(onCancel).toHaveBeenCalledWith('a'); expect(onSendNow).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('explains an unconfirmed row and shows the host\'s note on a waiting row only', () => {
    render(<QueuedMessagesStrip queuedMessages={[
      { queueId: 'a', content: 'unknown delivery', timestamp: 0, status: 'uncertain', notice: 'Queued delivery is unconfirmed.' },
      { queueId: 'b', content: 'next', timestamp: 1, status: 'waiting', notice: 'Waiting for the message box in the terminal to be empty.' },
      { queueId: 'c', content: 'later', timestamp: 2, status: 'waiting' },
    ]} onCancel={vi.fn()} />);
    expect(screen.queryByText('Queued delivery is unconfirmed.')).toBeNull();
    expect(screen.getAllByText('Waiting for the message box in the terminal to be empty.')).toHaveLength(1);
    expect(screen.getByText('later').parentElement!.textContent).toBe('later');
  });

  it('Send now sends the message it sits on', () => {
    const onSendNow = vi.fn();
    render(<QueuedMessagesStrip
      queuedMessages={[{ queueId: 'a', content: 'first', timestamp: 0 }, { queueId: 'b', content: 'second', timestamp: 0 }]}
      onSendNow={onSendNow} onCancel={() => {}} onEdit={() => {}} />);
    const buttons = screen.getAllByRole('button', { name: 'Interrupt and send now' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]);
    expect(onSendNow).toHaveBeenCalledWith('b');
  });

  it('shows no Send now button where the host cannot offer one', () => {
    render(<QueuedMessagesStrip queuedMessages={[{ queueId: 'a', content: 'first', timestamp: 0 }]} onCancel={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Interrupt and send now' })).toBeNull();
  });

  // WHY: beside a page the chat is about 300px wide; side by side, the words became a one-word-wide column.
  it('lets a row with a note put its buttons under the words when there is no room beside them', () => {
    render(<QueuedMessagesStrip queuedMessages={[{ queueId: 'a', content: 'unknown delivery', timestamp: 0, status: 'uncertain' }]} onCancel={vi.fn()} />);
    const words = screen.getAllByTestId('queued-row-text').at(-1)!.parentElement!;
    // styling-hook: the minimum width is the mechanism that pushes the buttons down; jsdom has no layout
    expect(words.className).toContain('min-w-48');
    // styling-hook: wrapping is the mechanism that lets the buttons go under the words; jsdom has no layout
    expect(words.parentElement!.className).toContain('flex-wrap');
  });
});

describe('a message that will not send by itself', () => {
  it('is not called queued, and keeps its edit, cancel and send buttons', () => {
    render(<QueuedMessagesStrip queuedMessages={[{ queueId: 'a', content: 'kept', timestamp: 0, paused: true }, { queueId: 'b', content: 'waiting', timestamp: 1 }]}
      onEdit={vi.fn()} onCancel={vi.fn()} onSendNow={vi.fn()} />);
    expect(screen.getByText('Not sent')).toBeTruthy();
    expect(screen.getAllByText('Queued')).toHaveLength(1);
    expect(screen.queryByText('Paused')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Resume queue and send now' })).toHaveLength(1);
  });
});

it('a pause that can end by itself stays "Paused"', () => {
  render(<QueuedMessagesStrip queuedMessages={[{ queueId: 'a', content: 'behind', timestamp: 0, paused: true, resumes: true }]} />);
  expect(screen.getByText('Paused')).toBeTruthy();
  expect(screen.queryByText('Not sent')).toBeNull();
});
