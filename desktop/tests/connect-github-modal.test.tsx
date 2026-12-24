// @vitest-environment jsdom
// The dialog blames the connection only when the connection is what failed.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import ConnectGithubModal from '../src/renderer/components/ConnectGithubModal';

afterEach(() => { cleanup(); delete (window as any).claude; });

const startFailing = (message: string) => {
  (window as any).claude = {
    github: {
      status: async () => ({ installed: true, authed: false }),
      connectStart: vi.fn(async () => { throw new Error(`Error invoking remote method 'github:connect-start': Error: ${message}`); }),
      connectCancel: () => {},
      onConnectDone: () => () => {},
    },
  };
  render(<ConnectGithubModal onClose={() => {}} />);
};

describe('Connect GitHub failures', () => {
  it('reads the reason through the desktop error wrapper', async () => {
    startFailing('refused');
    expect(await screen.findByText("GitHub didn't accept the request.")).toBeTruthy();
    expect(screen.queryByText(/check your connection/i)).toBeNull();
  });

  it('still says the connection when GitHub could not be reached', async () => {
    startFailing('network');
    expect(await screen.findByText("Couldn't reach GitHub — check your connection.")).toBeTruthy();
  });

  it('does not guess a cause for anything else', async () => {
    startFailing('something new');
    expect(await screen.findByText("Couldn't connect to GitHub.")).toBeTruthy();
  });

  it('does not say GitHub refused when GitHub was never asked', async () => {
    (window as any).claude = { github: { status: async () => { throw new Error('request timed out'); }, onConnectDone: () => () => {}, connectCancel: () => {} } };
    render(<ConnectGithubModal onClose={() => {}} />);
    expect(await screen.findByText("Couldn't connect to GitHub.")).toBeTruthy();
    expect(screen.queryByText(/didn't accept/)).toBeNull();
  });
});
