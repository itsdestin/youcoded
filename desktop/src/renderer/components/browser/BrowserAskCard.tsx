// The Browser's ask card, under the latest message while the assistant waits on the person. One card for
// both session kinds: the asks are the Browser's own rules, not the session's permission system.
//
// Site, form, final step and home-network address are permission asks, drawn by PermissionAsk like every other.
// "Needs you" and "no browser" are not, and keep their own buttons in the same frame.
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import type { BrowserPrompt, PromptAnswer } from '../../../shared/browser-types';
import { isRemoteMode } from '../../platform';
import { browserSupported, openBrowserPane, useBrowserExpanded, useBrowserPaneOpen, useBrowserPromptId, useBrowserState } from '../../state/browser-store';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { Button, ErrorState, ProgressBar } from '../ui';
import { GlobeIcon } from '../Icons';
import { useIsWatchedChat, useWatchedDeviceName } from '../../state/watch-state';
import { UnconfirmedNote } from '../tool-card/use-permission-respond';
import { announceFailed } from '../../utils/announce';
import { AskBox, AskBubble, AskFrame } from '../ask-card/AskCard';
import { useAskQueuePlace } from '../ask-card/queue-context';
import { ApprovalGroup } from '../tool-card/ApprovalGroup';
import { PermissionAsk } from '../tool-card/PermissionAsk';

function bridge() { return window.claude.browser; }

/** A press on these buttons that never arrives must be said: the assistant goes on waiting. The four
 *  permission asks are left alone, PermissionAsk puts its own line under them. */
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

/** The four permission asks: our words, and the answer goes to the browser instead of the session's permission socket. */
function BrowserPermission({ sessionId, prompt: p, answer }: { sessionId: string; prompt: BrowserPrompt; answer: (a: PromptAnswer, note?: string) => Promise<void | boolean> }) {
  const host = p.host ?? '';
  const copy = browserCardCopy(p);
  // What "Yes" means differs: a form or final step is one time; a site or home address covers the chat.
  const yes: PromptAnswer = p.kind === 'form' || p.kind === 'final' ? 'once' : 'allow_chat';
  const canAlways = (p.kind === 'site' || p.kind === 'form') && p.allowAlways !== false && !!host;
  const custom = useMemo(() => ({
    note: true,
    answer: async (d: object): Promise<boolean> => {
      const { decision, updatedPermissions } = d as { decision?: { behavior?: string; note?: string }; updatedPermissions?: unknown };
      const remember = Array.isArray(updatedPermissions) && updatedPermissions.length > 0;
      const sent = decision?.behavior === 'deny' ? await answer('no', decision.note) : await answer(remember ? 'allow_always' : yes);
      // false = it did not reach the computer that runs this chat. A throw, not `false`: the card reads `false` as "expired".
      if (sent === false) throw new Error('not-confirmed');
      return true;
    },
  }), [answer, yes]);
  return (
    <AskBubble>
      <ApprovalGroup label={copy.title} sessionId={sessionId}>
        <PermissionAsk
          // 'native-' makes the shared card offer Always allow (it has no Claude Code suggestions to go on).
          requestId={`native-browser-${p.id}`}
          card={{ icon: 'globe', title: copy.title, why: copy.body, thing: host ? <AskBox mono>{host}</AskBox> : undefined }}
          custom={custom}
          suppressAlwaysAllow={!canAlways}
          // A step that buys or sends is never answered by a stray Enter.
          noKeyboard={p.kind === 'final'}
        />
      </ApprovalGroup>
    </AskBubble>
  );
}

/** The two asks that are not permissions. */
function BrowserNotice({ title, body, children }: { title: string; body: ReactNode; children: ReactNode }) {
  const place = useAskQueuePlace();
  return (
    <AskBubble>
      <div role="group" aria-label="The browser is asking you">
        <AskFrame icon="globe" title={title} why={body} aside={place.count}>
          <div className="flex flex-wrap justify-end gap-2">{children}</div>
        </AskFrame>
      </div>
    </AskBubble>
  );
}

/** The browser prompt the CHAT draws, or null: an expanded panel, or any panel on a narrow screen, hides the chat, and
 *  two live copies would share Enter and the arrows. A selector: a busy browser pushes several times a second. */
export function useChatBrowserPrompt(sessionId: string): string | null {
  const id = useBrowserPromptId(sessionId);
  const paneOpen = useBrowserPaneOpen(sessionId);
  const narrow = useNarrowViewport();
  const expanded = useBrowserExpanded(sessionId);
  return expanded || (narrow && paneOpen) ? null : id;
}

/** Is this chat's browser on this device? A chat another device runs draws what that device published instead. */
export function useOwnBrowser(sessionId: string): boolean {
  const watched = useIsWatchedChat(sessionId);
  return browserSupported() && !watched;
}

/**
 * The same card for a chat another device runs, and on a phone whose computer is too old to show it the Browser: it comes from the conversation's `browserAsk`
 * fact and the answer goes back over `browser:answer`. A hand-off
 * needs the browser, so it offers only "I can't do this"; "no browser" cannot download from here.
 */
export const PhoneBrowserAskCard = memo(function PhoneBrowserAskCard({ sessionId, prompt: p }: { sessionId: string; prompt: BrowserPrompt }) {
  const [sending, setSending] = useState(false);
  const [unsure, setUnsure] = useState(false);
  const runsOn = useWatchedDeviceName(sessionId);
  const answer = useCallback(async (a: PromptAnswer, note?: string) => {
    setSending(true); setUnsure(false);
    try {
      // Only a chat another device runs answers false: the answer did not get there.
      const sent: unknown = await bridge().answer(sessionId, p.id, a, ...(note ? [note] as const : []));
      if (sent === false) setUnsure(true);
      return sent !== false;
    } finally { setSending(false); }
  }, [p.id, sessionId]);
  if (p.kind === 'site' || p.kind === 'form' || p.kind === 'final' || p.kind === 'local') {
    return <BrowserPermission key={p.id} sessionId={sessionId} prompt={p} answer={answer} />;
  }
  const copy = browserCardCopy(p);
  const body = p.kind === 'handoff' ? `${copy.body} Do this in the browser on ${runsOn ?? 'your computer'}.` : copy.body;
  return (
    <BrowserNotice title={copy.title} body={body}>
      <Button variant="secondary" size="sm" disabled={sending} onClick={() => void answer(p.kind === 'handoff' ? 'cant' : 'no').catch(sayFailed('send your answer'))}>
        {p.kind === 'handoff' ? "I can't do this" : 'Not now'}
      </Button>
      {unsure && <UnconfirmedNote />}
    </BrowserNotice>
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

const BrowserAskCard = memo(function BrowserAskCard({ sessionId, inPanel, held = false }: {
  sessionId: string; inPanel?: boolean;
  /** Another request is on show; this one waits its turn. Kept mounted, so a download it started is still followed. */
  held?: boolean;
}) {
  const state = useBrowserState(sessionId);
  const paneOpen = useBrowserPaneOpen(sessionId);
  const narrow = useNarrowViewport();
  const expanded = useBrowserExpanded(sessionId);
  const [sending, setSending] = useState(false);
  const prompt = state?.prompt ?? null;

  const answer = useCallback(async (a: PromptAnswer, note?: string) => {
    if (!prompt) return;
    setSending(true);
    try { await bridge().answer(sessionId, prompt.id, a, ...(note ? [note] as const : [])); } finally { setSending(false); }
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
  if ((!prompt && !downloading && !failed) || (held && prompt)) return null;
  // An expanded panel, or any panel on a narrow screen, hides the chat: the panel's copy is then the only one. Two
  // live copies would also share Enter and the arrows, so the hidden one could answer for the visible one.
  if (!inPanel && (expanded || (narrow && paneOpen))) return null;

  if (!prompt) {
    return (
      <AskBubble>
        {failed
          ? <BrowserDownloadFailed error={failed} onDismiss={() => setSawDownload(false)} />
          : <BrowserDownloadProgress percent={state!.downloadPercent ?? 0} />}
      </AskBubble>
    );
  }

  const p = prompt!;
  if (p.kind === 'site' || p.kind === 'form' || p.kind === 'final' || p.kind === 'local') {
    return <BrowserPermission key={p.id} sessionId={sessionId} prompt={p} answer={answer} />;
  }
  const copy = browserCardCopy(p);
  let actions: React.ReactNode;
  switch (p.kind) {
    case 'handoff':
      actions = (
        <>
          {/* Outlined, never bare text. */}
          <Button variant="secondary" size="sm" disabled={sending} onClick={() => void answer('cant').catch(sayFailed('send your answer'))}>I can't do this</Button>
          {!state?.windowShown && !state?.myChrome && !isRemoteMode() && (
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
    <BrowserNotice title={copy.title} body={(
      <>
        {copy.body}
        {p.kind === 'no-browser' && downloading && (
          <div className="pt-2">
            Downloading… {state!.downloadPercent}%
            <ProgressBar className="mt-1" percent={state!.downloadPercent ?? 0} />
          </div>
        )}
      </>
    )}>{actions}</BrowserNotice>
  );
});

export default BrowserAskCard;
