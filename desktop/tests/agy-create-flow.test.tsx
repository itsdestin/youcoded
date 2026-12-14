// @vitest-environment jsdom
// Antigravity create flow (slice 2b): the chooser row, the create payload, and the words for each stable error code.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import ModelPicker from '../src/renderer/components/model/ModelPicker';
import { AgyStartError } from '../src/renderer/components/AgyStartError';
import { agyErrorCopy } from '../src/renderer/utils/agy-error-copy';
import { buildSessionCreateArgs } from '../src/shared/session-create-args';
import { formatAgyError, type AgyErrorCode } from '../src/shared/agy-errors';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

afterEach(cleanup);

function bridge() {
  (globalThis as any).window.claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
    models: { onDownloadProgress: () => () => {} },
  };
}

describe('the provider chooser offers Antigravity', () => {
  it('lists exactly "Antigravity" when the create form asks for it, and picking it chooses the antigravity runtime', async () => {
    bridge();
    const onSelect = vi.fn();
    render(<ModelPicker value={null} onSelect={onSelect} includeAntigravity />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Antigravity/ }));
    expect(onSelect.mock.calls[0][0]).toEqual({ runtime: 'antigravity' });
  });

  it('does not list it where a conversation cannot change agent (resume, naming, model switch)', async () => {
    bridge();
    render(<ModelPicker value={null} onSelect={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Model' }));
    await screen.findByText(/Sonnet/);
    expect(screen.queryByRole('button', { name: /^Antigravity/ })).toBeNull();
  });
});

describe('the create payload', () => {
  it('an antigravity create carries no Claude alias, no skip-permissions, no binding and no preset', () => {
    const args = buildSessionCreateArgs({
      name: 'New Session', cwd: '/p', runtime: 'antigravity', model: 'sonnet', skipPermissions: true,
      binding: { providerId: 'p', modelId: 'm' }, preset: 'coder',
    });
    expect(args).toMatchObject({ provider: 'antigravity', skipPermissions: false });
    expect(args.model).toBeUndefined();
    expect(args.binding).toBeUndefined();
    expect(args.preset).toBeUndefined();
  });
});

describe('each stable error code has its own accurate words and the right buttons', () => {
  const codes: AgyErrorCode[] = ['not-installed', 'auth-required', 'spawn-failed', 'crashed-on-start', 'start-failed', 'no-saved-chat'];
  const wrap = (code: AgyErrorCode, detail = '') => `Error invoking remote method 'session:create': Error: ${formatAgyError(code, 'agy said so', detail)}`;

  it('maps every code (and nothing else) to a copy', () => {
    for (const code of codes) expect(agyErrorCopy(wrap(code))?.code).toBe(code);
    expect(agyErrorCopy("Couldn't start")).toBeNull();
    expect(agyErrorCopy(undefined)).toBeNull();
  });

  it('not-installed points at the install page; auth-required says to sign in with agy once', () => {
    expect(agyErrorCopy(wrap('not-installed'))!.message).toMatch(/isn't installed.*install page/i);
    expect(agyErrorCopy(wrap('auth-required'))!.message).toMatch(/run agy once and sign in/i);
  });

  it('crash/spawn/start failures show the computer\'s own words under Details, never a guessed cause', () => {
    const c = agyErrorCopy(wrap('crashed-on-start', 'exit code 1\nstderr: boom'))!;
    expect(c.details).toContain('stderr: boom');
    expect(c.message).not.toMatch(/because/i);
  });

  it.each(codes.filter((c) => c !== 'no-saved-chat'))('%s renders Try again', (code) => {
    const onRetry = vi.fn();
    render(<AgyStartError copy={agyErrorCopy(wrap(code))!} onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it('no-saved-chat cannot be retried: it offers Report bug only', () => {
    render(<AgyStartError copy={agyErrorCopy(wrap('no-saved-chat'))!} onRetry={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: /report bug/i })).toBeInTheDocument();
  });
});
