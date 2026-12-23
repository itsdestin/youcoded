// Shared setup for the tool-card tests: one fake `window.claude` with every surface a card can reach
// (the session socket for answers, the remote broadcast for other devices, the shell killer, the
// chat-search lookup) and one `mount` that draws the real card the way the chat does.
import { vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import ToolCard from '../../src/renderer/components/ToolCard';
import { ChatProvider } from '../../src/renderer/state/chat-context';
import { CardKeysLiveContext } from '../../src/renderer/state/card-keys-context';
import { __resetRememberedOpenForTests } from '../../src/renderer/hooks/useExpandAllToggle';
import type { ToolCallState } from '../../src/shared/types';

export const fakes = {
  respond: vi.fn(), broadcast: vi.fn(), killShell: vi.fn(), resolveChats: vi.fn(),
};
export function installClaude() {
  fakes.respond = vi.fn().mockResolvedValue(true);
  fakes.broadcast = vi.fn();
  fakes.killShell = vi.fn(async () => ({ ok: true }));
  fakes.resolveChats = vi.fn();
  (window as any).claude = {
    session: { respondToPermission: fakes.respond },
    remote: { broadcastAction: fakes.broadcast },
    native: { killShell: fakes.killShell },
    chatsearch: { resolve: fakes.resolveChats },
    tags: { list: vi.fn().mockResolvedValue([]) },
    on: {},
  };
}

// Fixtures are partial on purpose (the real objects carry more); one cast keeps them short.
export const T = (o: Record<string, unknown>) => o as unknown as ToolCallState;
// keysLive: undefined = the default (keys live); false = a chat that is not on screen.
export const ui = (tool: ToolCallState, keysLive?: boolean) => (
  <ChatProvider>
    {keysLive === undefined
      ? <ToolCard tool={tool} sessionId="s1" />
      : <CardKeysLiveContext.Provider value={keysLive}><ToolCard tool={tool} sessionId="s1" /></CardKeysLiveContext.Provider>}
  </ChatProvider>
);
// A card the person opened stays open under the same id; each mount here is a different card.
export const mount = (tool: ToolCallState, keysLive?: boolean) => { __resetRememberedOpenForTests(); return render(ui(tool, keysLive)); };

export const ask = (over: Record<string, unknown> = {}) => T({
  id: 'tool-1', toolUseId: 'tool-1', status: 'awaiting-approval', requestId: 'native-abc123', ...over,
});
export const bashAsk = (command: string, over: Record<string, unknown> = {}) =>
  ask({ toolName: 'Bash', input: { command }, denyListed: false, ...over });
export const writeAsk = (over: Record<string, unknown> = {}) =>
  ask({ toolName: 'Write', input: { file_path: '/tmp/x.txt', content: 'hi' }, ...over });

// Buttons are found by role and a loose pattern on one key word, never the exact label.
export const btn = (name: RegExp) => screen.getByRole('button', { name });
export const maybeBtn = (name: RegExp) => screen.queryByRole('button', { name });
export const click = (name: RegExp) => fireEvent.click(btn(name));
export const decision = (i = 0) => fakes.respond.mock.calls[i][1];
export const expandCard = () => fireEvent.click(screen.getByTestId('tool-card-chevron').closest('button')!);
export const pressEnter = () => fireEvent.keyDown(document.body, { key: 'Enter' });
export const expiredWasBroadcast = () => fakes.broadcast.mock.calls.some(([a]) => a?.type === 'PERMISSION_EXPIRED');
// Open a finished card the way a person does and hand back the text it shows.
export const openText = (tool: ToolCallState) => { mount(tool); expandCard(); return screen.getByTestId('tool-card-body').textContent ?? ''; };
