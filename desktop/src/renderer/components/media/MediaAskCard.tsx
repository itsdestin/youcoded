// The media money card, drawn from the `media-ask` session fact through ToolCard's own ask frame (as
// BrowserAskCard): no frame, button or colour of its own; only the words, answering to media:answer.
// It sends only {askId, choice, maker?, newLimit?}: main keeps the real price and offers and ignores anything
// a screen says about them.
import { memo, useCallback, useMemo, useState } from 'react';
import type { MediaAskFact, MediaAnswerRequest } from '../../../shared/media-types';
import type { ToolCallState } from '../../../shared/types';
import ToolCard from '../ToolCard';
import { PendingAskBubble } from '../PendingAskBubble';
import { Select } from '../ui';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { useMediaFile } from './media-file';
import { approveLabel, approveNote, limitSentence, limitText, LIMIT_LABEL, NO_HIGHER_LIMIT, makerOptionLabel, noticeText } from './media-copy';

type Decision = { decision?: { behavior?: string }; allowForChat?: boolean };

const CHATGPT_URL = 'https://chatgpt.com';

/** Opens Settings at Cloud providers (App.tsx listens: the same event "Manage models…" uses). */
function openCloudProviders() { window.dispatchEvent(new CustomEvent('youcoded:open-model-providers')); }

async function send(req: MediaAnswerRequest): Promise<boolean> {
  const r = await (window as any).claude.media.answer(req);
  // "no such ask" = someone else (another window, the phone) answered first: the card is about to clear, so this is not a failure to report.
  if (r?.ok || r?.error === 'no such ask') return true;
  // Throw, not false: ToolCard drops a false silently and the card looks dead. A throw keeps it answerable.
  const why = typeof r?.error === 'string' ? r.error : 'the answer was not accepted';
  // `refusal`: ToolCard shows main's reason, not "couldn't confirm your answer reached the session".
  throw Object.assign(new Error(why), { refusal: why });
}

export const MediaAskCard = memo(function MediaAskCard({ sessionId, ask }: { sessionId: string; ask: MediaAskFact }) {
  const narrow = useNarrowViewport();
  const makers = ask.makers ?? [];
  const [makerId, setMakerId] = useState(ask.makerId ?? makers[0]?.id ?? '');
  const options = ask.limit?.options ?? [];
  const [newLimit, setNewLimit] = useState<number | undefined>(options[0]);
  const maker = makers.find((m) => m.id === makerId) ?? makers[0];

  // Memoised: ToolCard is memo'd; fresh objects would redraw it and reset its focus ring.
  const tool = useMemo<ToolCallState>(() => ({
    toolUseId: `media-ask-${ask.id}`, toolName: 'MediaAsk', input: {}, status: 'awaiting-approval',
    // 'native-' makes the shared card treat it as native (it has no Claude Code suggestions to go on); the money branch ignores it otherwise.
    requestId: `native-media-${ask.id}`, permissionMode: 'ask',
  }), [ask.id]);

  const answerFor = useCallback((d: Decision): Promise<boolean> => {
    const deny = d?.decision?.behavior === 'deny';
    if (ask.kind === 'limit') {
      // The button is off with nothing picked; this is a backstop, never a silent decline.
      if (!deny && newLimit === undefined) return Promise.resolve(false);
      return send(deny ? { askId: ask.id, choice: 'decline' } : { askId: ask.id, choice: 'approve', newLimit });
    }
    if (deny) return send({ askId: ask.id, choice: 'decline' });
    return send({ askId: ask.id, choice: d.allowForChat ? 'allow-chat' : 'approve', ...(maker ? { maker: maker.id } : {}) });
  }, [ask.id, ask.kind, newLimit, maker]);

  const toolAsk = useMemo(() => {
    if (ask.kind === 'chatgpt-only' || ask.kind === 'no-provider') {
      const chatgpt = ask.kind === 'chatgpt-only';
      return {
        label: approveLabel(ask), question: noticeText(ask.kind, ask.media),
        // The primary button goes to Cloud providers; either answer clears the notice (main).
        money: { approve: 'Connect a provider', approveVariant: 'primary' as const, decline: chatgpt ? 'Open chatgpt.com' : 'Not now' },
        answer: async (d: Decision) => {
          const connect = d?.decision?.behavior !== 'deny';
          if (connect) openCloudProviders();
          else if (chatgpt) void (window as any).claude.shell.openExternal(CHATGPT_URL);
          return send({ askId: ask.id, choice: connect ? 'approve' : 'decline' });
        },
      };
    }
    if (ask.kind === 'limit' && ask.limit) {
      return {
        label: LIMIT_LABEL, question: limitSentence(ask.limit.limitUsd),
        // Nothing to raise it to: Continue off, a sentence saying so, no empty dropdown. Stop still works.
        note: options.length === 0 ? NO_HIGHER_LIMIT : undefined,
        money: {
          approve: 'Continue', decline: 'Stop', approveDisabled: options.length === 0,
          // Only the limits the card was sent are offered.
          lead: options.length === 0 ? undefined : <Select size="sm" options={options.map((o) => ({ value: String(o), label: `Raise to ${limitText(o)}` }))} value={String(newLimit ?? '')}
            onChange={(v) => setNewLimit(Number(v))} className="w-36" aria-label="New limit" />,
        },
        answer: answerFor,
      };
    }
    // Two static class strings (the design lint cannot check a built one).
    const picker = (wide: boolean) => wide
      ? <Select size="sm" options={makers.map((m) => ({ value: m.id, label: makerOptionLabel(m) }))} value={makerId} onChange={setMakerId} className="w-80" aria-label="Who makes it" />
      : <Select size="sm" options={makers.map((m) => ({ value: m.id, label: makerOptionLabel(m) }))} value={makerId} onChange={setMakerId} aria-label="Who makes it" />;
    return {
      label: approveLabel(ask),
      // At phone width the picker moves under the request: 320px ran past the card.
      detail: narrow || makers.length === 0 ? undefined : <span className="flex items-center gap-1.5"><span>·</span>{picker(true)}</span>,
      question: `“${ask.prompt}”`,
      body: ask.edit || (narrow && makers.length > 0) ? (
        <div className="flex flex-col gap-2">
          {ask.edit && <EditThumb sessionId={sessionId} edit={ask.edit} />}
          {/* A picture from outside the project is about to leave this computer: show where it lives. */}
          {ask.edit?.outside && ask.edit.folder && <p className="text-3xs text-fg-muted break-all">From outside this project: {ask.edit.folder}</p>}
          {narrow && makers.length > 0 && picker(false)}
        </div>
      ) : undefined,
      note: approveNote(maker, ask.limit?.limitUsd, ask.media, !ask.edit?.outside),
      // No Allow for this chat on an outside picture: main asks for every such file anyway.
      money: { approve: 'Approve', decline: 'Decline', ...(ask.edit?.outside ? {} : { chat: 'Allow for this chat' }) },
      answer: answerFor,
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `ask` and the picks are the whole input
  }, [ask, makers, makerId, maker, narrow, options, newLimit, answerFor]);

  return (
    <PendingAskBubble>
      <div className="w-145 max-w-full"><ToolCard tool={tool} sessionId={sessionId} ask={toolAsk} /></div>
    </PendingAskBubble>
  );
});

/** Thumbnail of the picture being changed, read by media id: the fact carries no path and a window never
 *  opens one. One that cannot be shown is named in words, never a broken box. */
function EditThumb({ sessionId, edit }: { sessionId: string; edit: { name: string; mediaId?: string } }) {
  return edit.mediaId ? <EditThumbPicture sessionId={sessionId} name={edit.name} mediaId={edit.mediaId} /> : <p className="text-3xs text-fg-muted">Changing {edit.name}</p>;
}
function EditThumbPicture({ sessionId, name, mediaId }: { sessionId: string; name: string; mediaId: string }) {
  const load = useMediaFile(sessionId, mediaId);
  if (load.state === 'ready' && load.media.src) return <img src={load.media.src} alt={name} className="h-14 w-18 rounded-md object-cover" />;
  // Fixed size while loading, so nothing moves (rule 12).
  if (load.state === 'loading') return <div role="status" aria-label="Loading the picture" className="h-14 w-18 rounded-md bg-well animate-pulse" />;
  return <p className="text-3xs text-fg-muted">Changing {name}</p>;
}
