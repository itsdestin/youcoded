// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { AgyNoticeDialog } from '../src/renderer/components/AgyNoticeDialog';
import { resetAgyNotice } from '../src/renderer/state/agy-notice';
import { formatAgyError } from '../src/shared/agy-errors';
import { AGY_NOTICE_TITLE } from '../src/shared/agy-notice';
import { BuddyResumeList } from '../src/renderer/components/buddy/BuddyResumeList';

// Model catalog is unrelated to admission; keep the real gate, row and buttons.
vi.mock('../src/renderer/components/model/ModelPicker', () => ({ default: ({ onSelect, includeNative }: any) => (includeNative
  ? <button type="button" onClick={() => onSelect({ runtime: 'native', providerId: 'p', modelId: 'm' })}>pick a model</button> : null) }));
const create = vi.fn();
const query = vi.fn();
const takeover = vi.fn();
const force = vi.fn();
const openMain = vi.fn();
const row = { sessionId: 'past', name: 'A conversation', projectSlug: 'project', projectPath: '/project', lastModified: 1, provider: 'claude' };

beforeEach(() => {
  vi.resetAllMocks();
  window.matchMedia = vi.fn().mockImplementation((media) => ({ matches: false, media, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  window.claude = {
    session: { browse: vi.fn().mockResolvedValue([row]), create },
    defaults: { get: vi.fn().mockResolvedValue({ model: 'sonnet' }) },
    syncSpaces: { leaseQuery: query, leaseTakeover: takeover, leaseForce: force },
    buddy: { openMain },
  } as any;
  query.mockResolvedValue({ held: false });
});

async function start() {
  const onResumed = vi.fn();
  const view = render(<BuddyResumeList onResumed={onResumed} onCancel={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: /A conversation/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  return { ...view, onResumed };
}

describe('BuddyResumeList admission', () => {
  it('has no Skip permissions switch, so the Settings unlock does not turn it on for a resume', async () => {
    window.claude.defaults.get = vi.fn().mockResolvedValue({ model: 'sonnet', skipPermissions: true });
    create.mockResolvedValue({ id: 'opened', status: 'active' });
    await start();
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0][0].skipPermissions).toBe(false);
  });

  it('shows retry after backend denial and only opens after a successful retry', async () => {
    create.mockResolvedValueOnce({ status: 'lease-denied', device: 'laptop' }).mockResolvedValueOnce({ id: 'opened', status: 'active' });
    const { onResumed } = await start();
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(onResumed).toHaveBeenCalledWith('opened'));
    expect(create).toHaveBeenCalledTimes(2);
    expect(takeover).not.toHaveBeenCalled();
  });

  it('declining a claim denial never reports a resumed session', async () => {
    create.mockResolvedValue({ status: 'lease-denied', device: 'laptop' });
    const { onResumed } = await start();
    fireEvent.click(await screen.findByRole('button', { name: 'Leave it' }));
    await screen.findByRole('button', { name: 'Resume' });
    expect(onResumed).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledOnce();
  });

  it('routes explicit consent to the main pending flow without legacy takeover or create', async () => {
    query.mockResolvedValue({ held: true, device: 'laptop' });
    await start();
    fireEvent.click(await screen.findByRole('button', { name: 'Take over' }));
    await waitFor(() => expect(openMain).toHaveBeenCalledWith({ resume: row.sessionId }));
    expect(takeover).not.toHaveBeenCalled();
    expect(force).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('a model picked here goes to the main window with the handoff, so it is not asked for there again', async () => {
    query.mockResolvedValue({ held: true, device: 'laptop' });
    (window.claude.session.browse as any).mockResolvedValue([{ ...row, provider: 'native' }]);
    render(<BuddyResumeList onResumed={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /A conversation/ }));
    fireEvent.click(screen.getByRole('button', { name: 'pick a model' }));
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Take over' }));
    await waitFor(() => expect(openMain).toHaveBeenCalledWith({ resume: row.sessionId, binding: { providerId: 'p', modelId: 'm' } }));
  });

  it('an Antigravity chat asks for the first-use notice in this window; Cancel is not shown as a failure', async () => {
    (window.claude.session.browse as any).mockResolvedValue([{ ...row, provider: 'antigravity' }]);
    create.mockRejectedValueOnce(new Error(formatAgyError('notice-required', 'x', 'plugin'))).mockResolvedValueOnce({ id: 'opened', status: 'active' });
    render(<AgyNoticeDialog />);
    const { onResumed } = await start();
    const notice = await screen.findByRole('dialog', { name: AGY_NOTICE_TITLE });
    fireEvent.click(within(notice).getByRole('button', { name: 'Cancel' }));
    const again = await screen.findByRole('button', { name: 'Resume' });
    await waitFor(() => expect(again).not.toBeDisabled());
    expect(screen.queryByText("Couldn't resume this conversation.")).toBeNull();
    fireEvent.click(again);
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(onResumed).toHaveBeenCalledWith('opened'));
    expect(create.mock.calls[1][0]).toMatchObject({ resumeSessionId: 'past', agyNoticeAccepted: true });
    resetAgyNotice();
  });

  it('says why a resume failed, in the computer\'s own words', async () => {
    create.mockRejectedValue(new Error("Error invoking remote method 'session:create': Error: This conversation's project folder isn't on this device."));
    await start();
    expect(await screen.findByText("Couldn't resume this conversation: This conversation's project folder isn't on this device.")).toBeInTheDocument();
  });

  it('does not create while the user is deciding whether to hand off', async () => {
    query.mockResolvedValue({ held: true, device: 'laptop' });
    const { unmount, onResumed } = await start();
    await screen.findByRole('button', { name: 'Take over' });
    expect(create).not.toHaveBeenCalled();
    unmount();
    expect(onResumed).not.toHaveBeenCalled();
    expect(takeover).not.toHaveBeenCalled();
  });
});

describe('BuddyResumeList past its cap', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...row, sessionId: `s${i}`, name: `Chat ${i}`, lastModified: i }));
  it('offers the rest in the main window once there are more than it draws', async () => {
    (window.claude.session.browse as any).mockResolvedValue(many(21));
    const onCancel = vi.fn();
    render(<BuddyResumeList onResumed={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(await screen.findByRole('button', { name: 'All conversations in YouCoded' }));
    expect(openMain).toHaveBeenCalledWith({ show: 'resume' });
  });
  it('has no such button when everything is already listed', async () => {
    (window.claude.session.browse as any).mockResolvedValue(many(20));
    render(<BuddyResumeList onResumed={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByRole('button', { name: /Chat 19/ });
    expect(screen.queryByRole('button', { name: 'All conversations in YouCoded' })).toBeNull();
  });
});
