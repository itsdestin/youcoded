// @vitest-environment jsdom
// A device that knows it is behind says by how much, not only that the other one is off.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MeshPromptDialog } from '../src/renderer/components/MeshChatBits';
import { WatchStrip } from '../src/renderer/components/mesh/WatchChat';
import { resetSyncProblems } from '../src/renderer/state/sync-problems';
import { forgetSharedTabs } from '../src/renderer/components/mesh/session-chat';
import { watchWords, problemWords } from '../src/renderer/components/mesh/mesh-words';

afterEach(cleanup);
const prompt = (behindBy?: number) => ({ kind: 'offline' as const, busy: false, failure: null, fact: { chatId: 'claude-code:a', deviceName: 'Desktop', runtime: 'claude-code', contents: 'partial', behindBy } });

describe('the offline popup', () => {
  it('names how many newer lines the offline device has', () => {
    render(<MeshPromptDialog prompt={prompt(120) as never} onContinue={() => {}} onClose={() => {}} />);
    expect(screen.getByText(watchWords.behindOffline('Desktop', 120), { exact: false })).toBeInTheDocument();
  });
  it('says only that it is offline when nothing is known to be missing', () => {
    render(<MeshPromptDialog prompt={prompt() as never} onContinue={() => {}} onClose={() => {}} />);
    expect(screen.queryByText(/newer line/)).not.toBeInTheDocument();
  });
});

describe('above the message box of a chat whose project is behind', () => {
  const mount = (chatIds: string[]) => {
    resetSyncProblems(); forgetSharedTabs();
    (window as never as { claude: unknown }).claude = {
      session: { list: vi.fn(async () => [{ id: 's1', resumeSessionId: 'a', provider: 'claude' }]) },
      mesh: {
        syncProblems: async () => ({ ok: true, canResetup: true, projects: [{ project: 'p', name: 'p', folder: '/p', chatIds, items: [{ reason: 'newer-files-elsewhere', device: 'abcd1234' }] }] }),
        state: async () => ({ devices: [{ id: 'abcd1234ffff', name: 'Desktop' }] }),
      },
    };
    render(<WatchStrip sessionId="s1" />);
  };
  it('names the device that has the newer files', async () => {
    mount(['claude-code:a']);
    expect(await screen.findByText(`${problemWords.newerElsewhere('Desktop')}.`)).toBeInTheDocument();
  });
  it('says nothing in a chat of another project', async () => {
    mount(['claude-code:other']);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/newer files/)).not.toBeInTheDocument();
  });
});
