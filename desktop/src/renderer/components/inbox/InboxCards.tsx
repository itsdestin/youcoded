// The Inbox's cards. A question and a permission are drawn with the chat's own card parts, so they look the same in both places.
import { useState } from 'react';
import { Button, Pill, Textarea } from '../ui';
import type { PillTone } from '../ui/Pill';
import { AskFrame } from '../ask-card/AskCard';
import { KindIcon, type Glyph } from '../ask-card/glyphs';
import { toolWords } from '../ask-card/tool-words';
import { OWN_WORDS } from '../ask-question-normalize';
import { PermissionAsk } from '../tool-card/PermissionAsk';
import { asString } from '../../utils/tool-input';
import { Card, CardTools, QuietButton, StoryFacts, WayOn, WhereLine } from './InboxParts';
import type { NeedsYou, Snoozed, Stopped, Working } from './inbox-drawing';

function look(item: NeedsYou): { icon: Glyph; tone: PillTone; status: string } {
  if (item.kind === 'question') return { icon: 'question', tone: 'danger', status: `Question · ${item.waited}` };
  if (item.kind === 'permission') return { icon: item.icon, tone: 'danger', status: `Permission · ${item.waited}` };
  return { icon: 'finished', tone: 'ok', status: `Finished · ${item.waited}` };
}

export function ClosedCard({ item, onOpen }: { item: NeedsYou; onOpen: () => void }) {
  const { icon, tone, status } = look(item);
  return (
    <button type="button" aria-expanded={false} onClick={onOpen} className="inbox-card inbox-closed bg-inset border border-edge-card card-raised card-interactive">
      <span className="flex items-start gap-2">
        <span className="h-5 flex items-center"><KindIcon name={icon} className="w-4 h-4 text-accent" /></span>
        <span className="min-w-0 flex-1 text-sm leading-5 font-semibold text-fg">{item.title}</span>
        <span className="h-5 flex items-center"><Pill tone={tone} dot>{status}</Pill></span>
      </span>
      <WhereLine project={item.project} more={item.chat} last={`About ${item.story.takes.split('.')[0]}`} />
    </button>
  );
}

export function OpenCard({ item, reveal, snoozing }: { item: NeedsYou; reveal?: boolean; snoozing?: boolean }) {
  const { icon, tone, status } = look(item);
  const tools = <CardTools tone={tone} status={status} chat={item.chat} snoozing={snoozing} />;
  const story = <StoryFacts story={item.story} chat={item.chat} project={item.project} />;
  if (item.kind === 'permission') {
    return (
      <Card reveal={reveal}>
        <PermissionAsk requestId={`native-inbox-${item.id}`} toolName={item.tool.toolName} permissionMode="ask" noKeyboard
          command={asString(item.tool.input.command) || undefined} filePath={asString(item.tool.input.file_path) || undefined}
          card={{ icon: item.icon, title: item.title, aside: tools, thing: <>{story}{toolWords(item.tool).thing}</> }}
          // Taken here, so a press on a drawing never reaches a real request.
          onAnswerNow={() => true} />
      </Card>
    );
  }
  return (
    <Card reveal={reveal}>
      <AskFrame icon={icon} title={item.title} aside={tools}>
        {story}
        {item.kind === 'question' ? <Answer title={item.title} options={item.options} />
          : <div className="ask-foot"><Button size="footer" className="flex-1">{item.action}</Button></div>}
      </AskFrame>
    </Card>
  );
}

function Answer({ title, options }: { title: string; options: Extract<NeedsYou, { kind: 'question' }>['options'] }) {
  // Starts on the suggested one, so agreeing with it is one press.
  const [picked, setPicked] = useState(() => options.findIndex((o) => o.suggested));
  const [words, setWords] = useState('');
  return (
    <>
      <div className="ask-panel p-1" role="radiogroup" aria-label={title}>
        {options.map((o, i) => (
          <button key={o.label} type="button" role="radio" aria-checked={i === picked} data-on={i === picked || undefined} className="ask-option" onClick={() => setPicked(i === picked ? -1 : i)}>
            <span className="h-5 flex items-center"><span className="ask-dot" data-on={i === picked || undefined} aria-hidden="true" /></span>
            <span className="min-w-0 flex-1 flex flex-wrap items-baseline gap-x-2.5">
              <span className="font-medium text-fg">{o.label}</span>
              <span className="text-xs leading-snug text-fg-dim">{o.leads}</span>
            </span>
            {o.suggested && <span className="h-5 flex items-center"><Pill tone="info">Suggested</Pill></span>}
          </button>
        ))}
      </div>
      <div className="ask-form-foot">
        <Textarea size="sm" rows={1} className="ask-note" value={words} placeholder={OWN_WORDS} aria-label={OWN_WORDS} onChange={(e) => setWords(e.target.value)} />
        <Button disabled={picked < 0 && !words.trim()}>Send</Button>
      </div>
    </>
  );
}

export function StoppedCard({ item }: { item: Stopped }) {
  return (
    <Card>
      <AskFrame icon="stopped" title={item.title} aside={<CardTools tone="warning" status={item.status} chat={item.chat} />}>
        <WayOn words={item.detail} where={<WhereLine project={item.project} more={item.chat} />}>{item.action ? <Button>{item.action}</Button> : <Pill tone="info">Carries on at {item.resumes}</Pill>}</WayOn>
      </AskFrame>
    </Card>
  );
}

export function WorkingRows({ rows }: { rows: Working[] }) {
  return (
    <Card>
      {rows.map((w) => (
        <div key={w.chat} className="inbox-row">
          <span className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate text-sm leading-5 font-medium text-fg">{w.chat}</span><Pill tone="ok" dot>Working {w.time}</Pill></span>
          <WhereLine project={w.project} more={w.doing} />
        </div>
      ))}
    </Card>
  );
}

export function SnoozedRows({ rows }: { rows: Snoozed[] }) {
  return (
    <Card>
      {rows.map((s) => (
        <div key={s.title} className="inbox-row">
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-sm leading-5 font-medium text-fg">{s.title}</span>
            <Pill>Back at {s.back}</Pill>
            <QuietButton label="Bring back now"><KindIcon name="back" className="w-4 h-4" /></QuietButton>
          </span>
          <WhereLine project={s.project} more={s.chat} />
        </div>
      ))}
    </Card>
  );
}
