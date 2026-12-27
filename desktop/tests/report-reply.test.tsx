// @vitest-environment jsdom
// Reporting an assistant reply from the phone app: offered on every part of a reply, only there, and it sends
// the reply and the note and nothing else.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import { ContextMenuHost } from '../src/renderer/components/context-menu/ContextMenuHost';
import { ReportReplyDialog, REPORT_REPLY_MAX } from '../src/renderer/components/ReportReplyDialog';

const platform = (p: string) => { (window as any).__PLATFORM__ = p; };
const fetchMock = vi.fn();
beforeEach(() => { platform('android'); fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock); });
afterEach(() => { cleanup(); document.body.innerHTML = ''; vi.unstubAllGlobals(); platform('electron'); });

function chat(html: string) {
  const el = document.createElement('div');
  el.className = 'chat-scroll';
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}
const reportItem = (el: Element) => buildContextMenu(el as HTMLElement)?.find((e) => e.type === 'item' && e.id === 'report-reply');
const REPLY = '<div class="assistant-bubble"><div>private reasoning</div><span data-message-find-body="0"><p>Hello there</p><pre>code()</pre><a href="https://x.test">link</a><button>Copy</button></span><div>contents of private.txt</div></div>';

describe('where Report is offered', () => {
  it('is on the text, code and links of a reply in the phone app', () => {
    const el = chat(REPLY);
    for (const sel of ['p', 'pre', 'a']) expect(reportItem(el.querySelector(sel)!), sel).toBeTruthy();
  });
  it('covers a reply that is only a made picture', () => {
    const el = chat('<div class="assistant-bubble"><img src="data:image/png;base64,AA" alt="a cat" data-media-id="m1" data-media-session="s1"></div>');
    const heard = vi.fn();
    window.addEventListener('youcoded:report-reply', heard, { once: true });
    const item = reportItem(el.querySelector('img')!);
    if (item?.type === 'item') void item.run();
    expect((heard.mock.calls[0][0] as CustomEvent).detail.reply).toBe('[Picture: a cat]');
  });
  it('is not on the person\'s own message, nor on the computer', () => {
    expect(reportItem(chat('<div class="user-bubble"><p>mine</p></div>').querySelector('p')!)).toBeUndefined();
    platform('electron');
    expect(reportItem(chat(REPLY).querySelector('p')!)).toBeUndefined();
  });
});

describe('the report', () => {
  it('opens from the menu with the whole reply, without the app\'s own buttons', () => {
    const el = chat(REPLY);
    render(<ContextMenuHost />);
    const item = reportItem(el.querySelector('pre')!);
    act(() => { if (item?.type === 'item') void item.run(); });
    const shown = screen.getByRole('region', { name: 'The reply being reported' });
    expect(shown).toHaveTextContent('Hello there');
    expect(shown).toHaveTextContent('code()');
    expect(shown).not.toHaveTextContent('Copy');
    // Thinking and opened tool cards share the bubble; the dialog promises only the reply is sent.
    expect(shown).not.toHaveTextContent('private');
  });

  it('sends exactly the shown reply and the note', async () => {
    fetchMock.mockResolvedValue({ status: 200 });
    render(<ReportReplyDialog reply={'x'.repeat(REPORT_REPLY_MAX + 50)} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText(/What's wrong/), { target: { value: ' cruel ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Report sent');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.youcoded.ai/reports/ai-reply');
    expect(JSON.parse(init.body)).toEqual({ reply: 'x'.repeat(REPORT_REPLY_MAX), reason: 'cruel' });
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('keeps the note and says so when it could not be sent', async () => {
    fetchMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ status: 429 });
    render(<ReportReplyDialog reply="bad" onClose={() => {}} />);
    const note = screen.getByLabelText(/What's wrong/);
    fireEvent.change(note, { target: { value: 'cruel' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    expect(await screen.findByText(/Couldn't send the report/)).toBeInTheDocument();
    expect(note).toHaveValue('cruel');
    fireEvent.click(screen.getByRole('button', { name: 'Send report' }));
    await waitFor(() => expect(screen.getByText(/Too many reports/)).toBeInTheDocument());
  });
});
