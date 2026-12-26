// @vitest-environment jsdom
// Card #267 task 6: a finished make_picture call is drawn BY THE BUBBLE (a picture box inside the reply), not as a tool card in the step list —
// the same pull-out the deliverables card gets. A call that is still running, or whose result is not recognised, keeps its ordinary card.
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatAction, ChatState } from '../src/renderer/state/chat-types';

vi.mock('../src/renderer/components/MarkdownContent', async (orig) => ({
  ...(await orig<typeof import('../src/renderer/components/MarkdownContent')>()),
  default: ({ content }: { content: string }) => <div data-md>{content}</div>,
}));
vi.mock('../src/renderer/components/ToolCard', async (orig) => ({
  ...(await orig<typeof import('../src/renderer/components/ToolCard')>()),
  default: ({ tool }: { tool: { toolName: string } }) => <div data-tool={tool.toolName} />,
}));
import AssistantTurnBubble from '../src/renderer/components/AssistantTurnBubble';
import { clearMediaCache } from '../src/renderer/components/media/media-file';
import { broadcastExpandAll } from '../src/renderer/hooks/useExpandAllToggle';

(window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} });
(globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
broadcastExpandAll();
afterEach(() => { cleanup(); clearMediaCache(); delete (window as any).claude; });

const S = 'm';
function turnWith(resultOrNull: { text: string; error?: boolean } | null) {
  let state: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S });
  const acts: ChatAction[] = [
    { type: 'USER_PROMPT', sessionId: S, content: 'make a picture', timestamp: 1 },
    { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: S, uuid: 'a', text: 'Here is your picture.', timestamp: 2, partId: 't' },
    { type: 'TRANSCRIPT_TOOL_USE', timestamp: 3, sessionId: S, uuid: 'b', toolUseId: 'mk', toolName: 'make_picture', toolInput: { prompt: 'x' } },
    ...(resultOrNull ? [{ type: 'TRANSCRIPT_TOOL_RESULT', sessionId: S, uuid: 'c', toolUseId: 'mk', result: resultOrNull.text, isError: !!resultOrNull.error } as ChatAction] : []),
    { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: S, uuid: 'd', timestamp: 4, stopReason: 'end_turn', model: null, anthropicRequestId: null, usage: null },
  ];
  for (const a of acts) state = chatReducer(state, a);
  const s = state.get(S)!;
  const turn = [...s.assistantTurns.values()][0];
  return { s, turn };
}
function draw(r: { text: string; error?: boolean } | null) {
  (window as any).claude = { media: {
    info: vi.fn().mockResolvedValue({ ok: true, info: { mediaId: 'm_a1b2c3d4e5f60718', kind: 'picture', name: 'valley.png', maker: 'FLUX', costUsd: 0.03, width: 10, height: 10, onThisComputer: true } }),
    read: vi.fn().mockResolvedValue({ ok: true, mime: 'image/png', base64: 'AAAA', sizeBytes: 3 }),
  }, shell: {} };
  const { s, turn } = turnWith(r);
  return render(<ChatProvider><AssistantTurnBubble turn={turn} toolGroups={s.toolGroups} toolCalls={s.toolCalls} sessionId={S} showTimestamps={false} /></ChatProvider>);
}

describe('a made picture inside the reply', () => {
  it('replaces the tool card with the picture box', async () => {
    const { container } = draw({ text: 'Saved a.png; cost $0.03; media id m_a1b2c3d4e5f60718.\n[media kind=picture charged=yes id=m_a1b2c3d4e5f60718]' });
    await waitFor(() => expect(container.querySelector('img[data-media-id="m_a1b2c3d4e5f60718"]')).not.toBeNull());
    expect(container.querySelector('[data-tool="make_picture"]')).toBeNull();
    expect(container.querySelectorAll('.assistant-bubble')).toHaveLength(1);
  });
  it('a failure notice replaces the tool card too', () => {
    const { container } = draw({ text: 'The service refused the request, nothing charged. You may suggest.\n[media kind=refused charged=none]', error: true });
    expect(container.textContent).toContain('The service refused this');
    expect(container.textContent).toContain('Nothing was charged');
    expect(container.querySelector('[data-tool="make_picture"]')).toBeNull();
  });
  it('a call still running keeps its ordinary card', () => {
    const { container } = draw(null);
    expect(container.querySelector('[data-tool="make_picture"]')).not.toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });
  it('a result the app cannot place keeps its ordinary card (never guessed at)', () => {
    const { container } = draw({ text: 'prompt is required: say what the picture should show.\n[media kind=other charged=none]', error: true });
    expect(container.querySelector('[data-tool="make_picture"]')).not.toBeNull();
  });
});
