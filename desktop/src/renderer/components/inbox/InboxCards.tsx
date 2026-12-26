// The Inbox's cards. A question, a permission and a plan are the chat's own cards, so they look the same in both places.
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Button, ErrorState, LoadingState, Pill } from '../ui';
import type { PillTone } from '../ui/Pill';
import type { InboxItem, InboxProvider, InboxStopAction } from '../../../shared/inbox-types';
import type { ToolCallState } from '../../../shared/types';
import { AskFrame } from '../ask-card/AskCard';
import { KindIcon, type Glyph } from '../ask-card/glyphs';
import { dangerOf } from '../ask-card/danger';
import { toolWords } from '../ask-card/tool-words';
import { ToolAskCard } from '../ToolAskCard';
import { hookEventToAction } from '../../state/hook-dispatcher';
import { useChatDispatch } from '../../state/chat-context';
import { answerFromInbox } from '../../state/inbox-answer';
import type { ChatAction } from '../../state/chat-types';
import { asString } from '../../utils/tool-input';
import { Card, CardTools, QuietButton, StoryFacts, WayOn, WhereLine } from './InboxParts';
import { ageWords, backAtWords, doingWords } from './inbox-words';
import { carriesWords, stopButton, stopTitle, stopWords } from './stop-words';

/** A Claude Code plan is accepted only in its own menu. */
const PLAN_ON_CARD: Record<InboxProvider, boolean> = { native: true, claude: false, antigravity: false };

/** An item as a card shows it. */
export interface Shown { item: InboxItem; project: string }

/** The ask as the chat's cards read it, through the same reading of the hook's fields. */
function askTool(item: InboxItem): ToolCallState | null {
  if (!item.ask) return null;
  const action = hookEventToAction({ type: 'PermissionRequest', sessionId: item.sessionId ?? '', payload: { ...item.ask.payload, _requestId: item.ask.requestId } } as never);
  if (action?.type !== 'PERMISSION_REQUEST') return null;
  const { type: _type, sessionId: _session, toolName, input, ...rest } = action;
  return { ...rest, toolName, input, toolUseId: item.ask.requestId, status: 'awaiting-approval' } as ToolCallState;
}

/** A card's title: a permission's is the heading the chat's card carries. */
export function titleOf(item: InboxItem): string {
  if (item.kind === 'stopped') return item.stop ? stopTitle(item.stop) : 'This chat stopped';
  const tool = item.kind === 'permission' && !item.saved ? askTool(item) : null;
  if (!tool) return item.title;
  return dangerOf({ ...tool, command: asString(tool.input.command) || undefined })?.title ?? toolWords(tool, item.cwd).title;
}

function look(item: InboxItem): { icon: Glyph; tone: PillTone; status: string } {
  const age = ageWords(item.waitingSince);
  switch (item.kind) {
    case 'question': return { icon: 'question', tone: 'danger', status: `Question · ${age}` };
    case 'permission': {
      const tool = item.saved ? null : askTool(item);
      return { icon: tool ? toolWords(tool, item.cwd).icon : 'terminal', tone: 'danger', status: `Permission · ${age}` };
    }
    case 'plan': return { icon: 'list', tone: 'danger', status: `Plan · ${age}` };
    case 'finished': return { icon: 'finished', tone: 'ok', status: `Finished · ${age}` };
    case 'stopped': return { icon: 'stopped', tone: 'warning', status: item.stop?.reason === 'stuck' ? `Quiet for ${age}` : `Stopped ${age} ago` };
    default: return item.mayNeedYou ? { icon: 'question', tone: 'warning', status: `May need you · ${age}` } : { icon: 'question', tone: 'danger', status: `Waiting · ${age}` };
  }
}

export function ClosedCard({ item, project, onOpen }: Shown & { onOpen: () => void }) {
  const { icon, tone, status } = look(item);
  const title = titleOf(item);
  const takes = item.background?.takes;
  return (
    <button type="button" aria-expanded={false} onClick={onOpen} className="inbox-card inbox-closed bg-inset border border-edge-card card-raised card-interactive">
      <span className="flex items-start gap-2">
        <span className="h-5 flex items-center"><KindIcon name={icon} className="w-4 h-4 text-accent" /></span>
        <span className="min-w-0 flex-1 text-sm leading-5 font-semibold text-fg break-words">{title}</span>
        <span className="h-5 flex items-center"><Pill tone={tone} dot>{status}</Pill></span>
      </span>
      <WhereLine project={project} more={item.name === title ? '' : item.name} last={takes && `About ${takes.split('.')[0]}`} />
    </button>
  );
}

/** A truncated ask is fetched whole before anything on it can be agreed to. */
function useWholeAsk(item: InboxItem) {
  const cut = item.ask?.truncated ? item.ask.requestId : null;
  const [got, setGot] = useState<{ id: string; item: InboxItem | null } | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!cut) return;
    let gone = false;
    setGot(null);
    window.claude.inbox!.list(item.id).then(
      (s) => { if (!gone) { const whole = s.items.find((i) => i.id === item.id); setGot({ id: cut, item: whole?.ask && !whole.ask.truncated ? whole : null }); } },
      () => { if (!gone) setGot({ id: cut, item: null }); },
    );
    return () => { gone = true; };
  }, [cut, item.id, tries]);
  if (!cut) return { whole: item, failed: false, retry: () => {} };
  const mine = got?.id === cut ? got : null;
  return { whole: mine?.item ?? null, failed: !!mine && !mine.item, retry: () => setTries((n) => n + 1) };
}

export interface OpenCardProps extends Shown {
  reveal?: boolean;
  onOpenChat: () => void;
  /** The press came too late: the card is replaced by what happened. */
  onGone: (how: 'already-answered' | 'closed') => void;
}

export function OpenCard({ item, project, reveal, onOpenChat, onGone }: OpenCardProps) {
  const dispatch = useChatDispatch();
  const [failed, setFailed] = useState<{ again: () => void } | null>(null);
  const { icon, tone, status } = look(item);
  const snooze = (minutes: number) => { void window.claude.inbox!.snooze(item.id, Date.now() + minutes * 60_000); };
  const tools = <CardTools tone={tone} status={status} chat={item.name} onOpen={onOpenChat} onSnooze={snooze} />;
  const chat = `${item.name}, in ${project}${!item.saved ? ''
    : item.kind !== 'question' ? '. It closed with YouCoded. Open it to carry on, and it will ask again.'
    : item.sessionId ? '. It asked before YouCoded restarted. Your answer is sent to it.'
    : '. It closed with YouCoded. Your answer opens it again.'}`;
  const story = <StoryFacts background={item.background} chat={chat} />;

  const tell = useCallback((action: ChatAction) => {
    dispatch(action);
    (window.claude as { remote?: { broadcastAction?: (a: ChatAction) => void } }).remote?.broadcastAction?.(action);
  }, [dispatch]);
  const answer = useCallback(async (decision: object): Promise<boolean> => {
    setFailed(null);
    const result = await answerFromInbox({ sessionId: item.sessionId, requestId: item.ask!.requestId, decision, dispatch: tell });
    if (result === 'answered') return true;
    if (result === 'failed') setFailed({ again: () => { void answer(decision); } });
    else onGone(result);
    return false;
  }, [item, tell, onGone]);

  // A saved permission has no chat waiting on it.
  const here = !!item.ask && (item.kind === 'question'
    || (!item.saved && (item.kind === 'permission' || (item.kind === 'plan' && PLAN_ON_CARD[item.provider]))));
  const { whole, failed: unloaded, retry } = useWholeAsk(item);
  const tool = here && whole ? askTool(whole) : null;

  if (item.kind === 'stopped') return <StoppedCard item={item} project={project} reveal={reveal} tools={tools} onOpenChat={onOpenChat} />;
  return (
    <Card reveal={reveal}>
      {tool ? (
        // A question kept from before has no chat card to skip it on, so the Inbox's carries Skip.
        <ToolAskCard tool={tool} sessionId={item.sessionId ?? undefined} host={{ answer, aside: tools, above: story, cwd: item.cwd, skip: item.saved }} />
      ) : (
        <AskFrame icon={icon} title={titleOf(item)} aside={tools}>
          {story}
          {!here ? <div className="ask-foot"><Button size="footer" className="flex-1" onClick={onOpenChat}>Open the chat</Button></div>
            : unloaded ? <ErrorState message="The whole request could not be loaded." onRetry={retry} />
            : <LoadingState what="the request" />}
        </AskFrame>
      )}
      {failed && (
        <div className="pt-2">
          <ErrorState message="Your answer did not reach the chat. It is still waiting." onRetry={failed.again} moreActions={[{ label: 'Open the chat', onClick: onOpenChat }]} />
        </div>
      )}
    </Card>
  );
}

/** What a press that came too late found. */
export function GoneCard({ item, how, onDismiss }: { item: InboxItem; how: 'already-answered' | 'closed'; onDismiss: () => void }) {
  return (
    <Card>
      <AskFrame icon="finished" title={titleOf(item)}>
        <WayOn words={how === 'already-answered' ? 'Already answered. Your press changed nothing.' : 'This question closed before your answer arrived.'}>
          <Button variant="secondary" onClick={onDismiss}>OK</Button>
        </WayOn>
      </AskFrame>
    </Card>
  );
}

function StoppedCard({ item, project, reveal, tools, onOpenChat }: Shown & { reveal?: boolean; tools: ReactNode; onOpenChat: () => void }) {
  const stop = item.stop;
  const [failed, setFailed] = useState(false);
  const press = (action: InboxStopAction) => {
    if (action === 'open') { onOpenChat(); return; }
    setFailed(false);
    window.claude.inbox!.stoppedAction(item.id, action).then((ok) => setFailed(!ok), () => setFailed(true));
  };
  return (
    <Card reveal={reveal}>
      <AskFrame icon="stopped" title={titleOf(item)} aside={tools}>
        <WayOn words={stop ? stopWords(stop) : ''} where={<WhereLine project={project} more={item.name} />}>
          {stop?.carry ? (
            <>
              <Pill tone="info">{carriesWords(stop)}</Pill>
              <Button variant="secondary" onClick={() => press('cancel')}>Cancel</Button>
            </>
          ) : <Button onClick={() => press(stop?.action ?? 'open')}>{stop ? stopButton(stop) : 'Open the chat'}</Button>}
        </WayOn>
      </AskFrame>
      {failed && (
        <div className="pt-2">
          <ErrorState message="That did not go through. The chat is as it was." onRetry={() => press(stop!.carry ? 'cancel' : stop!.action)} moreActions={[{ label: 'Open the chat', onClick: onOpenChat }]} />
        </div>
      )}
    </Card>
  );
}

export function WorkingRows({ rows }: { rows: Shown[] }) {
  return (
    <Card>
      {rows.map(({ item, project }) => (
        <div key={item.id} className="inbox-row">
          <span className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate text-sm leading-5 font-medium text-fg">{item.name}</span><Pill tone="ok" dot>Working {ageWords(item.waitingSince)}</Pill></span>
          <WhereLine project={project} more={doingWords(item.tool)} />
        </div>
      ))}
    </Card>
  );
}

export function SnoozedRows({ rows }: { rows: Shown[] }) {
  return (
    <Card>
      {rows.map(({ item, project }) => (
        <div key={item.id} className="inbox-row">
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-sm leading-5 font-medium text-fg">{titleOf(item)}</span>
            <Pill>{backAtWords(item.snoozedUntil!)}</Pill>
            <QuietButton label="Bring back now" onClick={() => { void window.claude.inbox!.unsnooze(item.id); }}><KindIcon name="back" className="w-4 h-4" /></QuietButton>
          </span>
          <WhereLine project={project} more={item.name} />
        </div>
      ))}
    </Card>
  );
}
