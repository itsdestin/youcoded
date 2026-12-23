// The media money card, drawn from the `media-ask` session fact by PermissionAsk; only the words are its own,
// answering to media:answer.
// It sends only {askId, choice, maker?, newLimit?}: main keeps the real price and offers and ignores anything
// a screen says about them.
import { memo, useMemo, useState, type ReactNode } from 'react';
import type { MediaAskFact, MediaAnswerRequest } from '../../../shared/media-types';
import { Button, Select } from '../ui';
import { AskBubble, AskFacts, AskFrame } from '../ask-card/AskCard';
import { useAskQueuePlace } from '../ask-card/queue-context';
import { ApprovalGroup } from '../tool-card/ApprovalGroup';
import { PermissionAsk, type AskWords } from '../tool-card/PermissionAsk';
import { usePermissionRespond, UnconfirmedNote } from '../tool-card/use-permission-respond';
import { useMediaFile } from './media-file';
import { costText, formatUsd, limitSentence, limitText, LIMIT_LABEL, makerName, makerOptionLabel, NO_HIGHER_LIMIT, noticeText } from './media-copy';

type Decision = { decision?: { behavior?: string; note?: string }; allowForChat?: boolean };

const CHATGPT_URL = 'https://chatgpt.com';

/** Opens Settings at Cloud providers (App.tsx listens: the same event "Manage models…" uses). */
function openCloudProviders() { window.dispatchEvent(new CustomEvent('youcoded:open-model-providers')); }

async function send(req: MediaAnswerRequest): Promise<boolean> {
  const r = await (window as any).claude.media.answer(req);
  // "no such ask" = someone else (another window, the phone) answered first: the card is about to clear, so this is not a failure to report.
  if (r?.ok || r?.error === 'no such ask') return true;
  // Throw, not false: the card drops a false silently and the card looks dead. A throw keeps it answerable.
  const why = typeof r?.error === 'string' ? r.error : 'the answer was not accepted';
  // `refusal`: the card shows main's reason, not "couldn't confirm your answer reached the session".
  throw Object.assign(new Error(why), { refusal: why });
}

const NOUN = { picture: 'picture', video: 'video', sound: 'sound' } as const;

export const MediaAskCard = memo(function MediaAskCard({ sessionId, ask }: { sessionId: string; ask: MediaAskFact }) {
  const makers = ask.makers ?? [];
  const [makerId, setMakerId] = useState(ask.makerId ?? makers[0]?.id ?? '');
  const options = ask.limit?.options ?? [];
  const [newLimit, setNewLimit] = useState<number | undefined>(options[0]);
  const maker = makers.find((m) => m.id === makerId) ?? makers[0];
  const chosen = maker?.id;

  const custom = useMemo(() => ({
    answer: (d: Decision): Promise<boolean> => {
      const deny = d?.decision?.behavior === 'deny';
      if (deny) return send({ askId: ask.id, choice: 'decline', ...(d.decision?.note ? { note: d.decision.note } : {}) });
      if (ask.kind === 'limit') {
        // The button is off with nothing picked; this is a backstop, never a silent decline.
        return newLimit === undefined ? Promise.resolve(false) : send({ askId: ask.id, choice: 'approve', newLimit });
      }
      return send({ askId: ask.id, choice: d.allowForChat ? 'allow-chat' : 'approve', ...(chosen ? { maker: chosen } : {}) });
    },
  }), [ask.id, ask.kind, newLimit, chosen]);

  const noun = NOUN[ask.media] ?? 'picture';
  const outside = !!ask.edit?.outside;
  let body: ReactNode;
  if (ask.kind === 'chatgpt-only' || ask.kind === 'no-provider') {
    body = <ProviderNotice ask={ask} kind={ask.kind} />;
  } else {
    const limit = ask.kind === 'limit' && ask.limit ? ask.limit : null;
    const words: AskWords = limit ? {
      icon: 'palette', title: LIMIT_LABEL, why: limitSentence(limit.limitUsd),
      // Nothing to raise it to: Yes is off, a sentence says so, no empty dropdown. Stop still works.
      thing: <AskFacts rows={[{ name: 'Raise to', value: options.length === 0 ? NO_HIGHER_LIMIT
        : <Select size="sm" options={options.map((o) => ({ value: String(o), label: limitText(o) }))} value={String(newLimit ?? '')} onChange={(v) => setNewLimit(Number(v))} className="w-36" aria-label="New limit" /> }]} />,
    } : {
      icon: 'palette', title: `${ask.edit ? 'Change' : 'Make'} this ${noun}?`,
      thing: <AskFacts rows={[
        { name: noun.replace(/^./, (c) => c.toUpperCase()), value: ask.prompt },
        !!ask.edit && { name: 'Changing', value: <EditThumb sessionId={sessionId} edit={ask.edit} /> },
        // A picture from outside the project is about to leave this computer: show where it lives.
        outside && !!ask.edit?.folder && { name: 'From', value: `Outside this project: ${ask.edit.folder}` },
        makers.length > 1 ? { name: 'Made by', value: <Select plain options={makers.map((m) => ({ value: m.id, label: makerOptionLabel(m), chosen: makerName(m) }))} value={makerId} onChange={setMakerId} menuClassName="min-w-64" aria-label="Who makes it" /> }
          : !!maker && { name: 'Made by', value: makerName(maker) },
        !!maker && { name: 'Cost', value: costText(maker) },
        // No Allow for this chat on an outside picture: main asks for every such file anyway.
        !outside && ask.limit?.limitUsd !== undefined && { name: 'Limit', value: `Up to ${formatUsd(ask.limit.limitUsd)} if you allow it for this chat` },
      ]} />,
    };
    body = (
      <ApprovalGroup label={words.title} sessionId={sessionId}>
        <PermissionAsk
          requestId={`native-media-${ask.id}`} card={words}
          // Money is never spent by a stray key.
          noKeyboard suppressAlwaysAllow
          custom={limit ? { ...custom, no: 'Stop', yes: 'Raise limit and continue', yesDisabled: options.length === 0 }
            : { ...custom, note: true, ...(outside ? {} : { chat: 'Allow for this chat' }) }}
        />
      </ApprovalGroup>
    );
  }
  return <AskBubble>{body}</AskBubble>;
});

/** No provider can make it: the way to connect one. Either answer clears the notice (main). */
function ProviderNotice({ ask, kind }: { ask: MediaAskFact; kind: 'chatgpt-only' | 'no-provider' }) {
  const place = useAskQueuePlace();
  const chatgpt = kind === 'chatgpt-only';
  const { responding, failure, respond } = usePermissionRespond();
  const answer = (connect: boolean) => {
    if (connect) openCloudProviders();
    else if (chatgpt) void (window as any).claude.shell.openExternal(CHATGPT_URL);
    void respond(() => send({ askId: ask.id, choice: connect ? 'approve' : 'decline' }));
  };
  return (
    <AskFrame icon="palette" title="Connect a paid provider?" why={noticeText(kind, ask.media)} aside={place.count}>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" size="sm" disabled={responding} onClick={() => answer(false)}>{chatgpt ? 'Open chatgpt.com' : 'Not now'}</Button>
        <Button size="sm" disabled={responding} onClick={() => answer(true)}>Connect a provider</Button>
      </div>
      {failure && <div className="px-1.5 pt-2"><UnconfirmedNote /></div>}
    </AskFrame>
  );
}

/** Thumbnail of the picture being changed, read by media id: the fact carries no path and a window never
 *  opens one. One that cannot be shown is named in words, never a broken box. */
function EditThumb({ sessionId, edit }: { sessionId: string; edit: { name: string; mediaId?: string } }) {
  return edit.mediaId ? <EditThumbPicture sessionId={sessionId} name={edit.name} mediaId={edit.mediaId} /> : <>{edit.name}</>;
}
function EditThumbPicture({ sessionId, name, mediaId }: { sessionId: string; name: string; mediaId: string }) {
  const load = useMediaFile(sessionId, mediaId);
  if (load.state === 'ready' && load.media.src) return <img src={load.media.src} alt={name} className="h-14 w-18 rounded-md object-cover" />;
  // Fixed size while loading, so nothing moves (rule 12).
  if (load.state === 'loading') return <div role="status" aria-label="Loading the picture" className="h-14 w-18 rounded-md bg-well animate-pulse" />;
  return <>{name}</>;
}
