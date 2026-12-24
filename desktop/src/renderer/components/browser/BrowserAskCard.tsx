// The Browser's ask card, under the latest message while the assistant waits on the person. One card for
// both session kinds: the asks are the Browser's own rules, not the session's permission system.
//
// Site, form, final step and home-network address are permission asks, so they render THROUGH ToolCard's
// own ask card inside the chat's PendingAskBubble; no button or box for them is drawn here. "Needs you"
// and "no browser" are not permission asks and keep their own buttons in the same bubble.
import { memo, useCallback, useMemo, useState } from 'react';
import type { BrowserPrompt, PromptAnswer } from '../../../shared/browser-types';
import { openBrowserPane, useBrowserExpanded, useBrowserPaneOpen, useBrowserState } from '../../state/browser-store';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { Button, ErrorState, ProgressBar } from '../ui';
import { GlobeIcon } from '../Icons';
import { announceFailed } from '../../utils/announce';
import ToolCard from '../ToolCard';
import { PendingAskBubble } from '../PendingAskBubble';
import type { ToolCallState } from '../../../shared/types';

function bridge() { return window.claude.browser; }

/** A press on these buttons that never arrives must be said: the assistant goes on waiting. The four
 *  permission asks are left alone, ToolCard puts its own line under them. */
const sayFailed = (what: string) => (err: unknown) => announceFailed(what, err);
const cancelDownload = () => { void bridge().cancelDownload().catch(sayFailed('cancel the download')); };

interface Copy { title: string; body: string }

/** Plain-language title and body for a card (exported for tests). For the four permission asks the body is
 *  the small note under the buttons, so it says only what each answer covers. */
export function browserCardCopy(p: BrowserPrompt): Copy {
  switch (p.kind) {
    case 'site':
      return {
        title: p.message,
        body: p.allowAlways === false
          ? 'Yes covers this chat. This is your own Chrome, where you\'re signed in.'
          : `Yes covers this chat.${p.host ? ` Always allow remembers ${p.host}.` : ''} It still asks before sending, buying or deleting.`,
      };
    case 'form':
      return {
        title: p.message,
        body: p.allowAlways === false
          ? 'Yes lets it send this one form. This is your own Chrome, where you\'re signed in.'
          : `Yes lets it send this one form.${p.host ? ` Always allow remembers ${p.host}.` : ''}`,
      };
    case 'final':
      return { title: p.message, body: 'This looks like a step that buys, sends, posts, deletes or submits something.' };
    case 'local':
      return { title: p.message, body: 'Yes covers this chat. These pages can control your router, your devices or programs you\'re running.' };
    case 'handoff':
      return { title: 'The assistant needs you in the browser', body: p.message };
    case 'no-browser':
      return { title: 'Browser needed', body: 'YouCoded can download one for the assistant (about 150 MB, kept inside YouCoded).' };
  }
}

/** The header line of each permission ask (ToolCard's `display.label`; the site is its detail). */
const ASK_LABEL: Partial<Record<BrowserPrompt['kind'], string>> = {
  site: 'Using a website',
  form: 'Sending a form',
  final: 'A final step',
  local: 'Home-network address',
};

/** The four permission asks, shaped as a waiting tool call: ToolCard's `ask` prop swaps in our words and
 *  sends the answer to the browser instead of the session's permission socket. */
function PermissionAsk({ sessionId, prompt: p, answer }: { sessionId: string; prompt: BrowserPrompt; answer: (a: PromptAnswer) => Promise<void> }) {
  const host = p.host ?? '';
  const copy = browserCardCopy(p);
  // Memoised: ToolCard is memo'd; a fresh object would redraw it and reset its focus ring.
  const tool = useMemo<ToolCallState>(() => ({
    toolUseId: `browser-ask-${p.id}`,
    toolName: 'BrowserAsk',
    input: {},
    status: 'awaiting-approval',
    // 'native-' makes the shared card offer Always allow (it has no Claude Code suggestions to go on).
    requestId: `native-browser-${p.id}`,
    permissionMode: 'ask',
  }), [p.id]);
  // What "Yes" means differs: a form or final step is one time; a site or home address covers the chat.
  const yes: PromptAnswer = p.kind === 'form' || p.kind === 'final' ? 'once' : 'allow_chat';
  const canAlways = (p.kind === 'site' || p.kind === 'form') && p.allowAlways !== false && !!host;
  const ask = useMemo(() => ({
    label: ASK_LABEL[p.kind] ?? 'The browser is asking',
    detail: host || undefined,
    question: copy.title,
    note: copy.body,
    noAlways: !canAlways,
    // A step that buys or sends is never answered by a stray Enter.
    noKeyboard: p.kind === 'final',
    answer: async (d: any): Promise<boolean> => {
      const remember = Array.isArray(d?.updatedPermissions) && d.updatedPermissions.length > 0;
      await answer(d?.decision?.behavior === 'deny' ? 'no' : remember ? 'allow_always' : yes);
      return true;
    },
  }), [p.kind, host, copy.title, copy.body, canAlways, answer, yes]);
  return (
    <PendingAskBubble>
      <ToolCard tool={tool} sessionId={sessionId} ask={ask} />
    </PendingAskBubble>
  );
}

/**
 * The same card on a PHONE, which has no Browser of its own: it comes from the conversation's `browserAsk`
 * fact and the answer goes back over `browser:answer`, the one Browser channel a phone may use. A hand-off
 * needs the browser, so it offers only "I can't do this"; "no browser" cannot download from here.
 */
export const PhoneBrowserAskCard = memo(function PhoneBrowserAskCard({ sessionId, prompt: p }: { sessionId: string; prompt: BrowserPrompt }) {
  const [sending, setSending] = useState(false);
  const answer = useCallback(async (a: PromptAnswer) => {
    setSending(true);
    try { await bridge().answer(sessionId, p.id, a); } finally { setSending(false); }
  }, [p.id, sessionId]);
  if (p.kind === 'site' || p.kind === 'form' || p.kind === 'final' || p.kind === 'local') {
    return <PermissionAsk key={p.id} sessionId={sessionId} prompt={p} answer={answer} />;
  }
  const copy = browserCardCopy(p);
  const body = p.kind === 'handoff' ? `${copy.body} Do this in the browser on your computer.` : copy.body;
  return (
    <PendingAskBubble>
      <div role="group" aria-label="The browser is asking you">
        <div className="flex items-start gap-2">
          <GlobeIcon className="w-4 h-4 mt-0.5 text-fg-muted shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-fg">{copy.title}</div>
            <p className="text-xs text-fg-2 mt-1">{body}</p>
          </div>
        </div>
        <div className="flex flex-wrap justify-end gap-2 mt-3">
          <Button variant="secondary" size="sm" disabled={sending} onClick={() => void answer(p.kind === 'handoff' ? 'cant' : 'no').catch(sayFailed('send your answer'))}>
            {p.kind === 'handoff' ? "I can't do this" : 'Not now'}
          </Button>
        </div>
      </div>
    </PendingAskBubble>
  );
});

/** The browser download under way, wherever it was started. */
export function BrowserDownloadProgress({ percent }: { percent: number }) {
  return (
    <div role="status">
      <div className="flex items-center gap-2 text-sm text-fg">
        <GlobeIcon className="w-4 h-4 text-fg-muted" />
        <span>Downloading a browser for the assistant… {percent}%</span>
      </div>
      <ProgressBar className="mt-2" percent={percent} />
      <div className="flex justify-end mt-2">
        <Button variant="secondary" size="sm" onClick={cancelDownload}>Cancel</Button>
      </div>
    </div>
  );
}

export function BrowserDownloadFailed({ error, onDismiss }: { error: string; onDismiss?: () => void }) {
  return (
    <ErrorState message="The download didn't finish." details={error} onRetry={() => void bridge().download().catch(sayFailed('start the download'))}
      moreActions={onDismiss ? [{ label: 'Not now', onClick: onDismiss }] : undefined} />
  );
}

const BrowserAskCard = memo(function BrowserAskCard({ sessionId, inPanel }: { sessionId: string; inPanel?: boolean }) {
  const state = useBrowserState(sessionId);
  const paneOpen = useBrowserPaneOpen(sessionId);
  const narrow = useNarrowViewport();
  const expanded = useBrowserExpanded(sessionId);
  const [sending, setSending] = useState(false);
  const prompt = state?.prompt ?? null;

  const answer = useCallback(async (a: PromptAnswer) => {
    if (!prompt) return;
    setSending(true);
    try { await bridge().answer(sessionId, prompt.id, a); } finally { setSending(false); }
  }, [prompt, sessionId]);

  const openWindow = useCallback(async () => {
    setSending(true);
    try { await bridge().openWindowForHandoff(sessionId); } catch (err) { sayFailed('show the window')(err); } finally { setSending(false); }
  }, [sessionId]);

  const downloading = state?.downloadPercent != null;
  // Only a card that showed this download's progress reports its failure; a chat opened later stays quiet.
  const [sawDownload, setSawDownload] = useState(false);
  if (downloading && !sawDownload) setSawDownload(true);
  const failed = !downloading && sawDownload ? state?.installError ?? null : null;
  if (!prompt && !downloading && !failed) return null;
  // An expanded panel, or any panel on a narrow screen, hides the chat: the panel's copy is then the only one. Two
  // live copies would also share Enter and the arrows, so the hidden one could answer for the visible one.
  if (!inPanel && (expanded || (narrow && paneOpen))) return null;

  if (!prompt) {
    return (
      <PendingAskBubble>
        {failed
          ? <BrowserDownloadFailed error={failed} onDismiss={() => setSawDownload(false)} />
          : <BrowserDownloadProgress percent={state!.downloadPercent ?? 0} />}
      </PendingAskBubble>
    );
  }

  const p = prompt!;
  if (p.kind === 'site' || p.kind === 'form' || p.kind === 'final' || p.kind === 'local') {
    return <PermissionAsk key={p.id} sessionId={sessionId} prompt={p} answer={answer} />;
  }
  const copy = browserCardCopy(p);
  let actions: React.ReactNode;
  switch (p.kind) {
    case 'handoff':
      actions = (
        <>
          {/* Outlined, never bare text. */}
          <Button variant="secondary" size="sm" disabled={sending} onClick={() => void answer('cant').catch(sayFailed('send your answer'))}>I can't do this</Button>
          {!state?.windowShown && !state?.myChrome && (
            <Button variant="secondary" size="sm" disabled={sending} onClick={() => void openWindow()}>Show window</Button>
          )}
          {!paneOpen && (
            <Button variant="secondary" size="sm" disabled={sending} onClick={() => openBrowserPane(sessionId)}>Show the browser</Button>
          )}
          <Button variant="primary" size="sm" disabled={sending} onClick={() => void answer('done').catch(sayFailed('send your answer'))}>I'm done</Button>
        </>
      );
      break;
    case 'no-browser':
      actions = downloading ? (
        <Button variant="secondary" size="sm" onClick={cancelDownload}>Cancel</Button>
      ) : (
        <>
          <Button variant="secondary" size="sm" disabled={sending} onClick={() => void answer('no').catch(sayFailed('send your answer'))}>Not now</Button>
          <Button variant="primary" size="sm" disabled={sending} onClick={() => void answer('download').catch(sayFailed('start the download'))}>Download</Button>
        </>
      );
      break;
  }

  return (
    <PendingAskBubble>
    <div role="group" aria-label="The browser is asking you">
      <div className="flex items-start gap-2">
        <GlobeIcon className="w-4 h-4 mt-0.5 text-fg-muted shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-fg">{copy.title}</div>
          <p className="text-xs text-fg-2 mt-1">{copy.body}</p>
          {p.kind === 'no-browser' && downloading && (
            <div className="mt-2">
              <div className="text-2xs text-fg-muted">Downloading… {state!.downloadPercent}%</div>
              <ProgressBar className="mt-1" percent={state!.downloadPercent ?? 0} />
            </div>
          )}
        </div>
      </div>
      <div className="flex flex-wrap justify-end gap-2 mt-3">{actions}</div>
    </div>
    </PendingAskBubble>
  );
});

export default BrowserAskCard;
