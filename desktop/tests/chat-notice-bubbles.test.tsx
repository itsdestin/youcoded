// @vitest-environment jsdom
// Every notice card in the chat sits in the same bubble as a reply: its margins, tail and theme hooks
// (`.assistant-bubble`, which theme bubble styles, phone density and the buddy all target). Compared with a
// REAL reply bubble, so changing one without the other fails here.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { AssistantTurn } from '../src/renderer/state/chat-types';

vi.mock('../src/renderer/components/MarkdownContent', () => ({
  default: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock('../src/renderer/state/limit-resume-store', () => ({
  useLimitResume: () => ({ phase: 'offer', resetsAt: Date.now() + 3_600_000 }),
}));

import AssistantTurnBubble from '../src/renderer/components/AssistantTurnBubble';
import AttentionBanner from '../src/renderer/components/AttentionBanner';
import { KeepGoingRow } from '../src/renderer/components/KeepGoingRow';
import { LimitResumeRow } from '../src/renderer/components/LimitResumeRow';
import { ClaudeConnectionNotice, ClaudeSignInNotice } from '../src/renderer/components/SignInNotices';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';

(window as any).matchMedia = (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} });
(globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };

afterEach(() => { cleanup(); delete (window as any).claude; });

/** The reply bubble's own classes and its row's spacing. The width cap is left out: a readable reply moves it
 *  to a wrapper. */
function replyBubble() {
  const turn: AssistantTurn = { id: 't', segments: [{ type: 'text', content: 'Done.', messageId: 'm' }], timestamp: 0, stopReason: null, model: null, usage: null, anthropicRequestId: null };
  const { container } = render(
    <ChatProvider>
      <AssistantTurnBubble turn={turn} toolGroups={new Map()} toolCalls={new Map()} sessionId="s" showTimestamps={false} />
    </ChatProvider>,
  );
  const bubble = container.querySelector('.assistant-bubble')!;
  expect(bubble.classList).toContain('rounded-bl-sm'); // the tail: proof a real reply bubble was measured
  const classes = [...bubble.classList].filter((c) => !c.startsWith('max-w-'));
  const spacing = [...container.firstElementChild!.classList].filter((c) => /^p[xy]-/.test(c));
  cleanup();
  return { classes, spacing };
}

const NOTICES: [string, React.ReactElement][] = [
  ['stuck', <AttentionBanner state="stuck" />],
  ['stuck, own engine', <AttentionBanner state="stuck" provider="native" />],
  ['session died', <AttentionBanner state="session-died" anthropicRequestId="req_1" />],
  ['stalled', <AttentionBanner state="stalled" stalledSince={Date.now()} onRetry={() => {}} onStop={() => {}} />],
  ['error, plain', <AttentionBanner state="error" errorMessage="upstream 502" onRetry={() => {}} anthropicRequestId="req_1" />],
  ['error, plan limit', <AttentionBanner state="error" errorMessage="You have reached ChatGPT's 5-hour session limit (Resets @ 6:43pm)." onSwitchProviders={() => {}} accountLinks />],
  ['error, OpenRouter credit', <AttentionBanner state="error" errorMessage="Not enough credit." errorCode="openrouter-credit-short" accountLinks />],
  ['error, sorted by kind', <AttentionBanner state="error" errorKind="temporary" errorCode="overloaded" providerType="anthropic" errorMessage="Overloaded" onRetry={() => {}} />],
  ['ChatGPT sign-in', <AttentionBanner state="error" errorCode="chatgpt-signin-expired" />],
  ['Antigravity sign-in', <AttentionBanner state="error" errorCode="antigravity-signin-required" />],
  ['OpenRouter key', <AttentionBanner state="error" errorCode="openrouter-key-rejected" />],
  ['no internet', <AttentionBanner state="error" errorCode="no-internet" onRetry={() => {}} />],
  ['Claude sign-in', <ClaudeSignInNotice latest />],
  ['task unfinished', <KeepGoingRow onKeepGoing={() => {}} />],
  ['plan limit, continue at reset', <LimitResumeRow sessionId="s" visible />],
];

function expectReplyShaped(container: HTMLElement) {
  const reply = replyBubble();
  const bubbles = container.querySelectorAll('.assistant-bubble');
  expect(bubbles).toHaveLength(1);
  const bubble = bubbles[0];
  expect([...bubble.classList]).toEqual(expect.arrayContaining(reply.classes));
  expect(bubble.className).toContain('max-w-17/20'); // the reply's 85%
  const row = bubble.parentElement!;
  expect([...row.classList]).toEqual(expect.arrayContaining([...reply.spacing, 'in-view']));
  // One padding of each kind: an extra px-4 or py-2.5 left behind would win or lose by stylesheet order.
  expect([...bubble.classList].filter((c) => /^p[xy]?-/.test(c)).sort()).toEqual(reply.classes.filter((c) => /^p[xy]?-/.test(c)).sort());
}

describe('chat notice cards are shaped like reply bubbles', () => {
  it.each(NOTICES)('%s', (_name, notice) => {
    // Copied out, because replyBubble() renders its own tree and cleans up after itself.
    const { container } = render(notice);
    const html = container.cloneNode(true) as HTMLElement;
    cleanup();
    expectReplyShaped(html);
  });

  it('a phone or browser gets the same bubble for the Claude sign-in', () => {
    (window as any).__PLATFORM__ = 'browser';
    try {
      const { container } = render(<ClaudeSignInNotice latest />);
      const html = container.cloneNode(true) as HTMLElement;
      cleanup();
      expectReplyShaped(html);
    } finally {
      delete (window as any).__PLATFORM__;
    }
  });

  it('Claude Code\'s connection error, confirmed offline', async () => {
    (window as any).claude = { network: { check: async () => ({ online: false }) } };
    const { container } = render(<ClaudeConnectionNotice fallback={<span>reply</span>} />);
    await act(async () => {});
    expect(container.textContent).toContain('No internet connection.');
    const html = container.cloneNode(true) as HTMLElement;
    cleanup();
    expectReplyShaped(html);
  });

  it('keeps the request id under the bubble, not inside it', () => {
    const { container } = render(<AttentionBanner state="session-died" anthropicRequestId="req_1" />);
    const bubble = container.querySelector('.assistant-bubble')!;
    expect(bubble.textContent).not.toContain('req_1');
    expect(bubble.parentElement!.textContent).toContain('req_1');
  });

  it('right-clicking its words offers a reply\'s menu, so an error can be copied', () => {
    const { getByText } = render(<div className="chat-scroll"><AttentionBanner state="error" errorMessage="upstream 502" /></div>);
    const ids = (buildContextMenu(getByText('upstream 502')) ?? []).flatMap((e) => (e.type === 'item' && !e.disabled ? [e.id] : []));
    expect(ids).toEqual(['ask', 'copy', 'select-all']);
  });
});
