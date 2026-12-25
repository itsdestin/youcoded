import { useState } from 'react';
import {
  AnchorTip, Button, Callout, CARD_LEVEL_1, Dialog, FoldRow, Pill, SectionLabel, SegmentedTabs, Select, SettingRow, Slider,
  TextInput, Toggle,
} from './ui';
import { isWorkbenchMode } from '../workbench-mode';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { OverlayPanel } from './overlays/Overlay';

// Review drawings of the local engine and model settings: real parts, practice values, nothing saved.
// Removed once a layout is chosen.

export type DraftChoices = {
  /** Where the all-models settings live. */
  engine: 'card' | 'window';
  /** How one model's settings are laid out. */
  model: 'fold' | 'tabs' | 'groups';
  /** How a changed setting is marked: null draws every row at its default. */
  mark: 'dot' | 'pill' | null;
  /** Whether a change saves at once or waits for Apply. */
  apply: 'now' | 'bar';
  /** The floating Apply line: the app's floating-notice look, or filled with the accent colour. */
  bar: 'plain' | 'accent';
  state: 'failed' | 'speed' | null;
  /** A phone or browser managing another computer. */
  remote: boolean;
};

function pick<T extends string>(raw: string | null, allowed: readonly T[]): T | null {
  return (allowed as readonly string[]).includes(raw ?? '') ? (raw as T) : null;
}

/** Null outside the workbench, and inside it until a `ls*` switch is given. */
export function localSettingsDraft(): DraftChoices | null {
  if (!isWorkbenchMode()) return null;
  const q = new URLSearchParams(location.search);
  if (![...q.keys()].some((k) => k.startsWith('ls'))) return null;
  return {
    engine: pick(q.get('lsEngine'), ['card', 'window'] as const) ?? 'card',
    model: pick(q.get('lsModel'), ['fold', 'tabs', 'groups'] as const) ?? 'fold',
    mark: pick(q.get('lsMark'), ['dot', 'pill'] as const),
    apply: pick(q.get('lsApply'), ['now', 'bar'] as const) ?? 'now',
    bar: pick(q.get('lsBar'), ['plain', 'accent'] as const) ?? 'plain',
    state: pick(q.get('lsState'), ['failed', 'speed'] as const),
    remote: q.get('lsRemote') === '1',
  };
}

const REMOTE_NAME = 'Living-room PC';

type RowSpec = {
  title: string;
  tip: string;
  description: string;
  /** What applying it disturbs. */
  applies: 'model' | 'models' | 'engine';
  /** A switch: the one control narrow enough to stay beside the words on a phone. */
  toggle?: boolean;
  control: React.ReactNode;
  /** The default, in the words the control uses. */
  fallback: string;
  changed?: boolean;
  below?: React.ReactNode;
};

function ResetIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 8a5 5 0 1 0 1.6-3.7" />
      <path d="M3 2.5V5h2.5" />
    </svg>
  );
}

function Row({ row, d }: { row: RowSpec; d: DraftChoices }) {
  const narrow = useNarrowViewport();
  const changed = !!row.changed && d.mark !== null;
  const applyWords = row.applies === 'engine' ? 'Restarts the engine.' : row.applies === 'models' ? 'Reloads the models in use.' : 'Reloads this model.';
  const description = (
    <>
      {row.description}{d.apply === 'now' ? ` ${applyWords}` : ''}
      {changed && d.mark === 'pill' && <> Default: {row.fallback}.</>}
    </>
  );
  const reset = changed && (d.mark === 'dot'
    ? <Button variant="ghost" size="icon" aria-label={`Reset ${row.title.toLowerCase()} to ${row.fallback}`}><ResetIcon /></Button>
    : <Button variant="ghost" size="sm">Reset</Button>);
  // On a phone only a switch sits beside the words; anything wider takes its own full line.
  const stack = narrow && !row.toggle;
  const control = <span className="flex items-center gap-1.5 shrink-0">{!stack && reset}{row.control}</span>;
  return (
    <SettingRow
      variant="item"
      title={(
        <span className="flex items-center gap-1.5">
          {changed && d.mark === 'dot' && <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" aria-label="Changed" />}
          {row.title}
          <AnchorTip label={`About ${row.title.toLowerCase()}`} title={row.title} widthClass="w-72">{row.tip}</AnchorTip>
          {changed && d.mark === 'pill' && <Pill tone="info">Changed</Pill>}
        </span>
      )}
      description={description}
      control={stack ? undefined : control}
      below={stack ? <div className="mt-1.5 flex items-center gap-1.5"><div className="flex-1 min-w-0">{row.control}</div>{reset}</div> : row.below}
    />
  );
}

function Pick({ value, options, label, wide = false }: { value: string; options: readonly string[]; label: string; wide?: boolean }) {
  const [v, setV] = useState(value);
  return (
    <span className={`block shrink-0 w-full ${wide ? 'sm:w-52' : 'sm:w-32'}`}>
      <Select size="sm" aria-label={label} value={v} onChange={setV} options={options.map((o) => ({ value: o, label: o }))} />
    </span>
  );
}

function Switch({ on, label }: { on: boolean; label: string }) {
  const [v, setV] = useState(on);
  return <Toggle checked={v} onChange={setV} aria-label={label} />;
}

function NumberBox({ value, label, placeholder }: { value: string; label: string; placeholder: string }) {
  const [v, setV] = useState(value);
  return <TextInput size="sm" type="number" aria-label={label} placeholder={placeholder} value={v} onChange={(e) => setV(e.target.value)} className="w-full sm:w-28" />;
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <SectionLabel className="pt-1.5 px-0.5">{title}</SectionLabel>
      {children}
    </div>
  );
}

/** Floats over the foot of the list once something changed, so no row moves. Null until then. */
function applyFooter(d: DraftChoices, count: string, effect: string): React.ReactNode {
  if (d.apply !== 'bar' || d.mark === null) return null;
  const accent = d.bar === 'accent';
  return (
    // Zero height, and the footer's own padding cancelled: the list keeps its full size underneath.
    <div className="relative h-0 -mb-3 sm:-mb-4">
      <OverlayPanel layer={3} role="status"
        className={`absolute bottom-3 left-0 right-0 flex items-center gap-x-3 px-4 py-2.5 text-xs shadow-lg ${accent ? 'bg-accent text-on-accent' : 'text-fg'}`}
        style={{ borderRadius: 'var(--radius-lg)' }}>
        <span className="min-w-0 flex flex-wrap gap-x-1.5">
          <span className="whitespace-nowrap font-medium">{count}</span>
          <span className={`whitespace-nowrap ${accent ? 'opacity-80' : 'text-fg-2'}`}>{effect}</span>
        </span>
        <span className="flex items-center gap-1.5 ml-auto shrink-0">
          <Button variant={accent ? 'on-accent-outline' : 'secondary'} size="sm">Discard</Button>
          <Button variant={accent ? 'on-accent-solid' : 'primary'} size="sm">Apply</Button>
        </span>
      </OverlayPanel>
    </div>
  );
}

/** Room at the foot of the list so the floating line never hides the last row. */
function ApplyClearance({ d }: { d: DraftChoices }) {
  return d.apply === 'bar' && d.mark !== null ? <div className="h-16" aria-hidden="true" /> : null;
}

function ResetAll({ d }: { d: DraftChoices }) {
  if (d.apply === 'bar') {
    return (<>
      <SettingRow variant="item" title="Reset all" description="Puts every setting here back to its default." control={<Button variant="secondary" size="sm">Reset all</Button>} />
      <ApplyClearance d={d} />
    </>);
  }
  return d.mark !== null ? <div className="flex justify-end"><Button variant="ghost" size="sm">Reset all to defaults</Button></div> : null;
}

const CONTEXT_SIZES = ['16k · about 2 GB', '32k · about 4 GB', '64k · about 8 GB', '128k · about 16 GB', '256k · about 32 GB'] as const;

// ── All models ────────────────────────────────────────────────────────────────────────────────

function engineRows(d: DraftChoices): { main: RowSpec[]; speed: RowSpec[]; memory: RowSpec[] } {
  const marked = d.mark !== null;
  return {
    main: [
      {
        title: 'Context length', applies: 'models', fallback: '64k', changed: marked,
        tip: 'How much of a conversation a model holds in mind at once. Longer costs memory. This is the starting point for every model; a model\u2019s own settings can override it.',
        description: 'How much of a chat a model remembers. Longer needs more memory.',
        control: <Pick wide label="Context length" value={marked ? CONTEXT_SIZES[3] : CONTEXT_SIZES[2]} options={CONTEXT_SIZES} />,
      },
      {
        title: 'Put idle models to sleep after', applies: 'models', fallback: '15 minutes',
        tip: 'A sleeping model gives its memory back. Its next reply takes a few seconds to a minute longer while it wakes. A model set to Keep loaded never sleeps.',
        description: 'Frees memory when a model is not being used.',
        control: <Pick label="Put idle models to sleep after" value="15 minutes" options={['5 minutes', '15 minutes', '30 minutes', '1 hour']} />,
      },
      {
        title: 'Guess ahead', applies: 'engine', fallback: 'on',
        tip: 'The engine guesses several words ahead, then checks the guesses in one go. Replies that repeat earlier text come back much faster. The words are exactly what the model would have written anyway.',
        description: 'Faster replies, most of all when text repeats. Same words either way.',
        toggle: true, control: <Switch on label="Guess ahead" />,
      },
    ],
    speed: [
      {
        title: 'Prompt chunk size', applies: 'engine', fallback: 'Standard',
        tip: 'How much of a long message the engine reads in one bite. Bigger bites can read sooner and take more memory; the best size depends on this computer.',
        description: 'Long messages can be read sooner. Larger sizes use more memory.',
        control: <Pick wide label="Prompt chunk size" value="Standard" options={['Standard', 'Large · about 0.8 GB more', 'Largest · about 2 GB more']} />,
      },
      {
        title: 'Chats at once', applies: 'engine', fallback: '4', changed: marked,
        tip: 'How many open chats can keep their place in a model. They share one pool of memory, so more chats means each one fits less.',
        description: 'More chats keep their place; each gets a smaller share of the context.',
        control: <Pick label="Chats at once" value={marked ? '2' : '4'} options={['1', '2', '3', '4', '6', '8']} />,
      },
      {
        title: 'Processor threads', applies: 'engine', fallback: 'Auto',
        tip: 'Only matters when a model runs partly or fully on the processor. Auto uses this computer\u2019s full-speed cores; a wrong number slows everything.',
        description: 'Only matters for models that do not fit on the graphics chip.',
        control: <Pick label="Processor threads" value="Auto" options={['Auto', '4', '8', '12', '16']} />,
      },
    ],
    memory: [
      {
        title: 'Compress context memory', applies: 'engine', fallback: 'Off',
        tip: 'Stores a chat\u2019s working memory in less space, so a bigger model or a longer chat fits. Long chats run somewhat slower. Both halves saves the most and only works where this computer\u2019s graphics support allows it.',
        description: 'Fits a bigger model or longer chat. Long chats run slower.',
        control: <Pick wide label="Compress context memory" value="Off" options={['Off', 'Half · saves about 4 GB', 'Both halves · saves about 8 GB']} />,
      },
    ],
  };
}

function EngineBody({ d }: { d: DraftChoices }) {
  const rows = engineRows(d);
  const [advanced, setAdvanced] = useState(true);
  return (
    <div className="space-y-1.5">
      {rows.main.map((r) => <Row key={r.title} row={r} d={d} />)}
      <FoldRow title="Advanced" description={advanced ? undefined : 'Speed, memory, engine build'} open={advanced} onToggle={setAdvanced}>
        <div className="space-y-1.5">
          <Group title="Speed">{rows.speed.map((r) => <Row key={r.title} row={r} d={d} />)}</Group>
          <Group title="Memory">{rows.memory.map((r) => <Row key={r.title} row={r} d={d} />)}</Group>
          <Group title="Engine">
            <SettingRow variant="item" title="Engine build" description="/home/you/.cache/llama.cpp" value="b13146 · Vulkan" />
          </Group>
        </div>
      </FoldRow>
      <ResetAll d={d} />
    </div>
  );
}

/** The all-models settings inside the engine card. */
export function EngineSettingsInCard({ d }: { d: DraftChoices }) {
  return (
    <div className="mt-2.5">
      <SectionLabel className="px-0.5 pb-1.5">Settings for every model{d.remote ? ` on ${REMOTE_NAME}` : ''}</SectionLabel>
      <EngineBody d={d} />
    </div>
  );
}

/** The all-models settings as a window of their own, opened from the engine card. */
export function EngineSettingsWindow({ d, open, onClose, screen }: { d: DraftChoices; open: boolean; onClose: () => void; screen: string }) {
  return (
    <Dialog open={open} onClose={onClose} title="Engine settings" subtitle={`Every model${d.remote ? ` on ${REMOTE_NAME}` : ''}`} size="document" layer={3} screen={screen}
      footer={applyFooter(d, '2 changes waiting.', 'Apply restarts the engine.')}>
      <EngineBody d={d} />
    </Dialog>
  );
}

// ── One model ─────────────────────────────────────────────────────────────────────────────────

function TemperatureControl({ changed }: { changed: boolean }) {
  const [v, setV] = useState(changed ? 0.4 : 0.7);
  return (
    <span className="flex items-center gap-2 w-full sm:w-52 shrink-0">
      <Slider aria-label="Temperature" min={0} max={2} step={0.05} value={v} onChange={setV} />
      <span className="text-2xs text-fg-2 tabular-nums w-8 text-right">{v.toFixed(2)}</span>
    </span>
  );
}

function SpeedTest({ ran }: { ran: boolean }) {
  return (
    <SettingRow
      variant="item"
      title="Test speed"
      description={ran ? 'The same short task each time, so results can be compared.' : 'Runs the same short task each time, about a minute.'}
      control={<Button variant="secondary" size="sm">{ran ? 'Test again' : 'Run test'}</Button>}
      below={ran ? (
        <div className="mt-1.5 grid grid-cols-[auto_1fr_1fr_1fr] gap-x-4 gap-y-0.5 text-2xs tabular-nums">
          <span />
          <span className="text-fg-muted">Reads a second</span><span className="text-fg-muted">Writes a second</span><span className="text-fg-muted">Memory</span>
          <span className="text-fg">Now</span>
          <span className="text-fg">412 words</span><span className="text-fg">61 words</span><span className="text-fg">14.2 GB</span>
          <span className="text-fg-muted">Before your last change</span>
          <span className="text-fg-muted">398 words</span><span className="text-fg-muted">49 words</span><span className="text-fg-muted">14.2 GB</span>
        </div>
      ) : undefined}
    />
  );
}

function modelRows(d: DraftChoices): Record<'basics' | 'speed' | 'memory' | 'replies', RowSpec[]> {
  const marked = d.mark !== null;
  const own = 'Model\u2019s own';
  return {
    basics: [
      {
        title: 'Context length', applies: 'model', fallback: 'same as every model', changed: marked,
        tip: 'How much of a conversation this model holds in mind at once. Left alone it follows the setting for every model. This model supports up to 256k.',
        description: marked ? 'Set for this model. Every other model uses 64k.' : 'Following the setting for every model.',
        control: <Pick wide label="Context length for this model" value={marked ? CONTEXT_SIZES[3] : 'Same as every model (64k)'} options={['Same as every model (64k)', ...CONTEXT_SIZES]} />,
      },
      {
        title: 'Keep loaded', applies: 'model', fallback: 'off',
        tip: 'A model that is kept loaded never sleeps, whatever the sleep time for every model says. It answers at once and holds its memory the whole time.',
        description: 'Never put this model to sleep. Instant replies, memory held.',
        toggle: true, control: <Switch on={false} label="Keep loaded" />,
      },
    ],
    speed: [
      {
        title: 'How far to guess ahead', applies: 'model', fallback: '2', changed: marked,
        tip: 'How many words this model\u2019s own guesser tries at a time. Further can help code and slow ordinary chat. It changes speed only, never the words.',
        description: 'Further can speed up code and slow ordinary chat.',
        control: <Pick label="How far to guess ahead" value={marked ? '3' : '2'} options={['1', '2', '3', '4']} />,
      },
    ],
    memory: [
      {
        title: 'Layers on graphics chip', applies: 'model', fallback: 'Auto',
        tip: 'A model is a stack of layers. Auto puts as many on the graphics chip as fit and runs the rest on the processor. Set a number only when Auto guesses wrong, for example to leave room for a second model.',
        description: 'Auto fits as many as the chip holds. This model has 41.',
        control: <Pick label="Layers on graphics chip" value="Auto" options={['Auto', 'None', '10', '20', '30', 'All 41']} />,
      },
      {
        title: 'Keep expert layers on the processor', applies: 'model', fallback: 'off',
        tip: 'This model is built from many small experts. Keeping them on the processor lets a model too big for the graphics chip run, with clearly slower replies.',
        description: 'Lets a model too big for the graphics chip run, more slowly.',
        toggle: true, control: <Switch on={false} label="Keep expert layers on the processor" />,
      },
    ],
    replies: [
      {
        title: 'Temperature', applies: 'model', fallback: `${own} (0.7)`, changed: marked,
        tip: 'How adventurous the model\u2019s word choice is. Lower is steadier and more repeatable; higher is more varied, with more slips in code.',
        description: 'Lower is steadier. Higher is more varied, with more slips in code.',
        control: <TemperatureControl changed={marked} />,
      },
      {
        title: 'Top-k', applies: 'model', fallback: own,
        tip: 'Only the K likeliest next words are considered. Lower keeps replies on the rails; higher allows rarer words.',
        description: 'How many candidate words are considered each step.',
        control: <NumberBox value="" placeholder="Own · 20" label="Top-k" />,
      },
      {
        title: 'Top-p', applies: 'model', fallback: own,
        tip: 'Considers the likeliest words until their combined chance reaches this share. Lower is more focused.',
        description: 'Share of likely words kept each step.',
        control: <NumberBox value="" placeholder="Own · 0.8" label="Top-p" />,
      },
      {
        title: 'Min-p', applies: 'model', fallback: own,
        tip: 'Drops words that are far less likely than the best one. Higher removes more odd choices.',
        description: 'Drops words far less likely than the best one.',
        control: <NumberBox value="" placeholder="Own · 0" label="Min-p" />,
      },
      {
        title: 'Repeat penalty', applies: 'model', fallback: own,
        tip: 'Discourages the model from repeating itself. 1 is off; much above 1.2 makes replies avoid words they need.',
        description: 'Discourages repeating. 1 is off.',
        control: <NumberBox value="" placeholder="Own · 1.05" label="Repeat penalty" />,
      },
    ],
  };
}

function ExtraFlags() {
  const [v, setV] = useState('');
  return (
    <div className={`${CARD_LEVEL_1} px-3 py-2`}>
      <p className="text-xs text-fg font-medium flex items-center gap-1">
        Extra engine flags
        <AnchorTip label="About extra engine flags" title="Extra engine flags" widthClass="w-72">
          Anything else the llama.cpp engine accepts on its command line, for options with no control here. The
          engine checks it before it is saved.
        </AnchorTip>
      </p>
      <TextInput id="draft-flags" aria-label="Extra engine flags" size="sm" placeholder="e.g. --mlock" value={v} onChange={(e) => setV(e.target.value)} className="w-full mt-1.5 font-mono" />
    </div>
  );
}

const TABS = [
  { id: 'basics', label: 'Basics' },
  { id: 'speed', label: 'Speed' },
  { id: 'memory', label: 'Memory' },
  { id: 'replies', label: 'Replies' },
] as const;

/** One model's settings. */
export function ModelSettingsDraft({ d, name }: { d: DraftChoices; name: string }) {
  const rows = modelRows(d);
  const [advanced, setAdvanced] = useState(true);
  const [tab, setTab] = useState<string>(d.state === 'speed' ? 'speed' : d.mark ? 'replies' : 'basics');
  const draw = (list: RowSpec[]) => list.map((r) => <Row key={r.title} row={r} d={d} />);
  const speed = <>{draw(rows.speed)}<SpeedTest ran={d.state === 'speed'} /></>;
  const failed = d.state === 'failed' && (
    <Callout
      tone="danger"
      title="This model stopped loading after your last change"
      actions={<Button size="sm">Undo the change</Button>}
    >
      <p>You changed Layers on graphics chip from Auto to All 41. The engine said:</p>
      <p className="mt-1 font-mono text-3xs text-fg-dim break-words">failed to allocate 21.4 GiB on Vulkan0: out of device memory</p>
    </Callout>
  );
  const tail = (
    <>
      {d.apply === 'now' && d.mark !== null && <p className="text-3xs text-fg-muted pt-1">Applies after the current reply.</p>}
      <ResetAll d={d} />
    </>
  );

  if (d.model === 'tabs') {
    return (
      <div className="space-y-2">
        {failed}
        <SegmentedTabs variant="contained" aria-label="Setting groups" tabs={TABS} value={tab} onChange={setTab} />
        <div className="space-y-1.5">
          {tab === 'basics' && draw(rows.basics)}
          {tab === 'speed' && speed}
          {tab === 'memory' && <>{draw(rows.memory)}<ExtraFlags /></>}
          {tab === 'replies' && draw(rows.replies)}
        </div>
        {tail}
      </div>
    );
  }
  if (d.model === 'groups') {
    return (
      <div className="space-y-1.5">
        {failed}
        {draw(rows.basics)}
        <Group title="Speed">{speed}</Group>
        <Group title="Memory">{draw(rows.memory)}</Group>
        <Group title="Replies">{draw(rows.replies)}</Group>
        <Group title="Engine"><ExtraFlags /></Group>
        {tail}
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      {failed}
      {draw(rows.basics)}
      <SpeedTest ran={d.state === 'speed'} />
      <FoldRow title="Advanced" description={advanced ? undefined : 'Speed, memory, replies, extra engine flags'} open={advanced} onToggle={setAdvanced}>
        <div className="space-y-1.5">
          <Group title="Speed">{draw(rows.speed)}</Group>
          <Group title="Memory">{draw(rows.memory)}</Group>
          <Group title="Replies">{draw(rows.replies)}</Group>
          <Group title="Engine"><ExtraFlags /></Group>
        </div>
      </FoldRow>
      {tail}
    </div>
  );
}

export function modelSettingsFooter(d: DraftChoices, name: string): React.ReactNode {
  return applyFooter(d, '3 changes waiting.', `Apply reloads ${name}.`);
}

export function draftModelSubtitle(d: DraftChoices, name: string): string {
  return d.remote ? `${name} · on ${REMOTE_NAME}` : name;
}
