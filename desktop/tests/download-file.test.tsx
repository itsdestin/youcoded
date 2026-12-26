// @vitest-environment jsdom
// The phone's Download notice: the host answers a code, and each code must be worded as the host actually
// decided, never guessed. The too-big card also passes project and record, so the host can authorize a
// tracked file through its record.
// the host can authorize a tracked file through its record.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, fireEvent } from '@testing-library/react';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';
import { downloadFile } from '../src/renderer/components/artifact-views/download-file';
import { RemoteFileCard } from '../src/renderer/components/artifact-views/RemoteFileCard';

const saved = (window as any).claude;
afterEach(() => { (window as any).claude = saved; });

async function noticeFor(answer: unknown, file = '/home/me/proj/report.pdf'): Promise<string> {
  const messages: string[] = [];
  const listen = (e: Event) => messages.push((e as CustomEvent).detail.message);
  window.addEventListener(APP_NOTICE_EVENT, listen);
  (window as any).claude = { artifacts: { download: vi.fn(async () => answer) } };
  try {
    await downloadFile(file);
  } finally {
    window.removeEventListener(APP_NOTICE_EVENT, listen);
  }
  expect(messages).toHaveLength(1);
  return messages[0];
}

describe('the Download notice', () => {
  it('a started download shows a notice naming the file', async () => {
    const msg = await noticeFor({ ok: true, url: 'http://h/download/t/report.pdf' });
    expect(msg).toBeTruthy();
    expect(msg).toContain('report.pdf');
  });

  it('names a file held on a Windows computer by its own name', async () => {
    const msg = await noticeFor({ ok: true }, 'C:\\Users\\sam\\notes.md');
    expect(msg).toContain('notes.md');
    expect(msg).not.toContain('Users');
  });

  it('each refusal code gets its own message, different from the general refusal', async () => {
    const codes = ['sensitive', 'outside-roots', 'not-a-file', 'orphan', 'busy'];
    const msgs = [];
    for (const error of codes) msgs.push(await noticeFor({ ok: false, error }));
    const general = await noticeFor({ ok: false, error: 'not-allowed' });
    expect(new Set([...msgs, general]).size).toBe(codes.length + 1);
  });

  it('the general refusal names no cause, and an unknown code is logged, not shown', async () => {
    const general = await noticeFor({ ok: false, error: 'not-allowed' });
    expect(general).not.toMatch(/outside|private|folder/);
    // WHY (waiting-notice R-words): technical text never reaches the notice; it goes to the log.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unknown = await noticeFor({ ok: false, error: 'EIO: i/o error' });
    expect(unknown).not.toContain('EIO');
    expect(warn).toHaveBeenCalledWith('[download] refused:', 'EIO: i/o error');
    warn.mockRestore();
  });
});

describe('the too-big card downloads through the record when it has one', () => {
  it('passes projectRoot and artifactId along with the path', () => {
    const download = vi.fn(async () => ({ ok: true }));
    (window as any).claude = { artifacts: { download } };
    const view = render(React.createElement(RemoteFileCard, {
      path: '/home/me/proj/docs/annual.pdf', sizeBytes: 24 * 1024 * 1024, reason: 'too-large',
      projectRoot: '/home/me/proj', artifactId: 'art-9',
    }));
    fireEvent.click(view.getByRole('button', { name: 'Download' }));
    expect(download).toHaveBeenCalledWith('/home/me/proj/docs/annual.pdf', { projectRoot: '/home/me/proj', artifactId: 'art-9' });
  });
});
