// The media money card, drawn in the chat from the `media-ask` session fact (card #267, design §4; approved pictures
// design3-media-approval-b-header*, design3-media-limit-card-ask-slim).
//
// WHY it goes THROUGH ToolCard's own ask frame (the Browser's precedent, BrowserAskCard.tsx): Destin (2026-11-18) rejected a look-alike
// card — "just use normal approval card styling". So there is no frame, button or colour of its own here; this file only supplies the words and
// sends the answer to media:answer instead of the permission socket.
// WHY the card sends only {askId, choice, maker?, newLimit?}: main keeps the real price and the offered makers/limits next to the ask and ignores
// anything a screen says about them, so this component never sends a price or a list.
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
  // WHY throw (R1): a refused answer used to return false, which ToolCard drops silently, so the buttons came back as if nothing happened and the card
  // looked dead. A throw keeps the card answerable; ToolCard shows the reason carried on it.
  const why = typeof r?.error === 'string' ? r.error : 'the answer was not accepted';
  // WHY `refusal`: ToolCard shows main's reason instead of "couldn't confirm your answer reached the session" (which would be wrong: it did reach, and was refused).
  throw Object.assign(new Error(why), { refusal: why });
}

export const MediaAskCard = memo(function MediaAskCard({ sessionId, ask }: { sessionId: string; ask: MediaAskFact }) {
  const narrow = useNarrowViewport();
  const makers = ask.makers ?? [];
  const [makerId, setMakerId] = useState(ask.makerId ?? makers[0]?.id ?? '');
  const options = ask.limit?.options ?? [];
  const [newLimit, setNewLimit] = useState<number | undefined>(options[0]);
  const maker = makers.find((m) => m.id === makerId) ?? makers[0];

  // WHY memoised: ToolCard is a memo component; fresh objects every render would redraw it for nothing and reset its focus ring.
  const tool = useMemo<ToolCallState>(() => ({
    toolUseId: `media-ask-${ask.id}`, toolName: 'MediaAsk', input: {}, status: 'awaiting-approval',
    // 'native-' makes the shared card treat it as native (it has no Claude Code suggestions to go on); the money branch ignores it otherwise.
    requestId: `native-media-${ask.id}`, permissionMode: 'ask',
  }), [ask.id]);

  const answerFor = useCallback((d: Decision): Promise<boolean> => {
    const deny = d?.decision?.behavior === 'deny';
    if (ask.kind === 'limit') {
      // WHY a Continue with nothing picked sends nothing (R8): it used to decline silently. The button is switched off in that case, so this is a backstop.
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
        // MOCKUP wording kept: "Connect a provider", "Open chatgpt.com", "Not now". The primary button goes to Cloud providers; either answer clears the notice (main).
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
        // R8: nothing to raise it to = Continue off, a plain sentence saying so, and no empty dropdown. Stop still works.
        note: options.length === 0 ? NO_HIGHER_LIMIT : undefined,
        money: {
          approve: 'Continue', decline: 'Stop', approveDisabled: options.length === 0,
          // MOCKUP wording kept: "Raise to $10". Only the limits the card was sent are offered.
          lead: options.length === 0 ? undefined : <Select size="sm" options={options.map((o) => ({ value: String(o), label: `Raise to ${limitText(o)}` }))} value={String(newLimit ?? '')}
            onChange={(v) => setNewLimit(Number(v))} className="w-36" aria-label="New limit" />,
        },
        answer: answerFor,
      };
    }
    // WHY two static class strings (the design lint cannot check a built one): w-80 in the card's top line, full width under the request on a phone.
    const picker = (wide: boolean) => wide
      ? <Select size="sm" options={makers.map((m) => ({ value: m.id, label: makerOptionLabel(m) }))} value={makerId} onChange={setMakerId} className="w-80" aria-label="Who makes it" />
      : <Select size="sm" options={makers.map((m) => ({ value: m.id, label: makerOptionLabel(m) }))} value={makerId} onChange={setMakerId} aria-label="Who makes it" />;
    return {
      label: approveLabel(ask),
      // WHY the picker moves under the request at phone width (approved design5-media-phone-adjusted): 320px ran past the card.
      detail: narrow || makers.length === 0 ? undefined : <span className="flex items-center gap-1.5"><span>·</span>{picker(true)}</span>,
      question: `“${ask.prompt}”`,
      body: ask.edit || (narrow && makers.length > 0) ? (
        <div className="flex flex-col gap-2">
          {ask.edit && <EditThumb sessionId={sessionId} edit={ask.edit} />}
          {/* WHY the folder: a picture from outside the chat's project is about to leave this computer; the person must see where it lives, not only its name. */}
          {ask.edit?.outside && ask.edit.folder && <p className="text-3xs text-fg-muted break-all">From outside this project: {ask.edit.folder}</p>}
          {narrow && makers.length > 0 && picker(false)}
        </div>
      ) : undefined,
      note: approveNote(maker, ask.limit?.limitUsd, ask.media, !ask.edit?.outside),
      // WHY no Allow for this chat on an outside picture: the main process asks for every such file, so the button could never apply and would only mislead.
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

/** The small copy of the picture being changed (approved S-edit: a thumbnail under the request). WHY it is read by media id through media:read: the fact carries
 *  no path, and a window never opens one. A picture that cannot be shown is named in words, never a broken box. */
function EditThumb({ sessionId, edit }: { sessionId: string; edit: { name: string; mediaId?: string } }) {
  return edit.mediaId ? <EditThumbPicture sessionId={sessionId} name={edit.name} mediaId={edit.mediaId} /> : <p className="text-3xs text-fg-muted">Changing {edit.name}</p>;
}
function EditThumbPicture({ sessionId, name, mediaId }: { sessionId: string; name: string; mediaId: string }) {
  const load = useMediaFile(sessionId, mediaId);
  if (load.state === 'ready' && load.media.src) return <img src={load.media.src} alt={name} className="h-14 w-18 rounded-md object-cover" />;
  // Fixed size while loading, so nothing moves when it arrives (rule 12).
  if (load.state === 'loading') return <div role="status" aria-label="Loading the picture" className="h-14 w-18 rounded-md bg-well animate-pulse" />;
  return <p className="text-3xs text-fg-muted">Changing {name}</p>;
}
