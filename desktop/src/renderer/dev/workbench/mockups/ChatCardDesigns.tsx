// Mockups for the chat-card design round: arrangement only, nothing here answers anything.
import type { ReactNode } from 'react';
import { PendingAskBubble } from '../../../components/PendingAskBubble';
import { Button, Radio } from '../../../components/ui';
import { BROAD_ALLOW_COLORS } from '../../../components/permissions/FullAutoStops';
import { UnifiedDiff } from '../../../components/diff/UnifiedDiff';
import { CheckIcon, ChevronIcon, FailIcon, NoteIcon, TerminalIcon } from '../../../components/Icons';

const Stack = ({ children }: { children: ReactNode }) => <div className="w-full py-3 space-y-3 bg-canvas">{children}</div>;
const Card = ({ children }: { children: ReactNode }) => <div className="w-[500px] max-w-full border border-edge rounded-lg overflow-hidden">{children}</div>;
const Pad = ({ children }: { children: ReactNode }) => <div className="px-3 py-3 space-y-2">{children}</div>;
const Title = ({ children }: { children: ReactNode }) => <p className="text-sm font-medium text-fg">{children}</p>;
const Hint = ({ children }: { children: ReactNode }) => <p className="text-xs text-fg-dim">{children}</p>;
const Code = ({ children }: { children: ReactNode }) => <pre className="text-xs font-mono bg-canvas border border-edge rounded-md px-2 py-1.5 whitespace-pre-wrap break-all text-fg">{children}</pre>;
const More = ({ children }: { children: ReactNode }) => <div className="flex items-center gap-1 text-xs text-fg-2"><ChevronIcon className="w-3 h-3" />{children}</div>;
const pill = 'px-3 py-1 text-xs font-medium rounded-lg';
const Yes = ({ children = 'Yes' }: { children?: ReactNode }) => <span className={`${pill} bg-green-400/60 text-green-100`}>{children}</span>;
const No = ({ children = 'No' }: { children?: ReactNode }) => <span className={`${pill} bg-red-400/60 text-red-100`}>{children}</span>;
const Always = ({ children = 'Always allow…' }: { children?: ReactNode }) => <span className={`${pill} ${BROAD_ALLOW_COLORS}`}>{children}</span>;
const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap items-center gap-2 pt-1">{children}</div>;
const Answers = () => <Row><Yes /><Always /><No /></Row>;

const CMD = 'rm -rf desktop/dist && npm run build';
const Diff = () => <UnifiedDiff oldStr={'<h1>Home</h1>'} newStr={'<h1>Welcome back</h1>'} />;

export const AskSentence = () => (
  <Stack>
    <PendingAskBubble><Card><Pad>
      <Title>Delete the folder “dist” and rebuild the app?</Title>
      <Hint>The deleted files can’t be brought back.</Hint>
      <Code>{CMD}</Code><Answers />
    </Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad>
      <Title>Change 1 line in Header.tsx?</Title><Diff /><Answers />
    </Pad></Card></PendingAskBubble>
  </Stack>
);

const Step = ({ n, children, note }: { n: number; children: ReactNode; note?: string }) => (
  <div className="flex items-start gap-2 text-sm text-fg">
    <span className="w-5 h-5 shrink-0 rounded-full border border-edge text-2xs text-fg-2 flex items-center justify-center">{n}</span>
    <span>{children}{note && <span className="block text-xs text-fg-dim">{note}</span>}</span>
  </div>
);
export const AskSteps = () => (
  <Stack>
    <PendingAskBubble><Card><Pad>
      <Title>The assistant wants to do 2 things</Title>
      <Step n={1} note="Can’t be undone">Delete the folder “dist”</Step>
      <Step n={2}>Rebuild the app</Step>
      <More>Show the command</More><Answers />
    </Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad>
      <Title>The assistant wants to change a file</Title>
      <Step n={1}>Change 1 line in Header.tsx</Step>
      <More>Show the change</More><Answers />
    </Pad></Card></PendingAskBubble>
  </Stack>
);
export const AskCommand = () => (
  <Stack>
    <PendingAskBubble><Card><Pad>
      <div className="flex items-center gap-1.5 text-xs text-fg-2"><TerminalIcon className="w-3.5 h-3.5" />Run this command?</div>
      <Code>{CMD}</Code>
      <Hint>Deletes the folder “dist”, then rebuilds the app.</Hint><Answers />
    </Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad>
      <div className="flex items-center gap-1.5 text-xs text-fg-2"><NoteIcon className="w-3.5 h-3.5" />Edit src/components/Header.tsx?</div>
      <Diff /><Answers />
    </Pad></Card></PendingAskBubble>
  </Stack>
);

const Says = ({ children }: { children: ReactNode }) => <p className="text-sm text-fg mb-2">{children}</p>;
const Line = ({ icon, children, detail }: { icon: ReactNode; children: ReactNode; detail?: ReactNode }) => (
  <div className="flex items-center gap-2 text-xs text-fg-2 py-0.5"><span className="shrink-0 text-fg-dim">{icon}</span><span>{children}</span>{detail && <span className="ml-auto text-fg-dim">{detail}</span>}</div>
);
const ok = <CheckIcon className="w-3.5 h-3.5" />; const bad = <FailIcon className="w-3.5 h-3.5" />;
const Plus = () => <span className="font-mono">+12 −3</span>;
const Tail = () => <><Line icon={ok}>Read ChatView.tsx, input-bar.tsx and 2 more</Line><Line icon={ok}>Searched the project for “scroll”</Line><Line icon={ok} detail={<Plus />}>Edited ChatView.tsx</Line><Line icon={bad}>Ran the tests: 2 failed</Line></>;
export const StepsLine = () => (
  <Stack>
    <PendingAskBubble><Says>The chat jumped because it scrolled before the new message was drawn. I changed the order.</Says>
      <div className="w-[500px] max-w-full flex items-center gap-2 text-xs text-fg-2">{bad}<span>Edited ChatView.tsx and ran the tests: 2 failed (+5 more)</span><span className="ml-auto"><ChevronIcon /></span></div>
    </PendingAskBubble>
    <PendingAskBubble><Says>The chat jumped because it scrolled before the new message was drawn. I changed the order.</Says>
      <div className="w-[500px] max-w-full"><div className="flex items-center gap-2 text-xs text-fg-2 pb-1">{bad}<span>Edited ChatView.tsx and ran the tests: 2 failed (+5 more)</span><span className="ml-auto"><ChevronIcon expanded /></span></div><div className="pl-5"><Tail /></div></div>
    </PendingAskBubble>
  </Stack>
);
export const StepsTimeline = () => (
  <Stack><PendingAskBubble><Says>The chat jumped because it scrolled before the new message was drawn. I changed the order.</Says>
    <div className="w-[500px] max-w-full"><div className="border-l border-edge pl-3 space-y-1"><Hint>3 earlier steps</Hint><Tail /></div></div>
  </PendingAskBubble></Stack>
);
export const StepsResults = () => (
  <Stack><PendingAskBubble><Says>The chat jumped because it scrolled before the new message was drawn. I changed the order.</Says>
    <div className="w-[500px] max-w-full space-y-2">
      <div className="border border-edge rounded-lg px-3 py-2 flex items-center gap-2"><NoteIcon className="w-4 h-4 text-fg-2" /><span className="text-sm text-fg">ChatView.tsx</span><span className="ml-auto text-xs text-fg-2"><Plus /></span><Button size="sm" variant="secondary">See change</Button></div>
      <div className="border border-destructive/40 bg-destructive/10 rounded-lg px-3 py-2 flex items-center gap-2"><FailIcon className="w-4 h-4 text-fg-2" /><span className="text-sm text-fg">Tests: 2 failed</span><span className="ml-auto"><Button size="sm" variant="secondary">See result</Button></span></div>
      <Line icon={<ChevronIcon className="w-3 h-3" />}>Also read 4 files and searched once</Line>
    </div>
  </PendingAskBubble></Stack>
);

const Opt = ({ t, d, on }: { t: string; d?: string; on?: boolean }) => (
  <div className={`px-3 py-2 rounded-lg border ${on ? 'border-accent bg-accent/15' : 'border-edge'}`}><p className="text-sm text-fg">{t}</p>{d && <Hint>{d}</Hint>}</div>
);
export const QuestionTap = () => (
  <Stack>
    <PendingAskBubble><Card><Pad><Title>What color for the walls?</Title><Opt t="Blue" d="Calm and bright" /><Opt t="Red" d="Warm and bold" /><Opt t="Something else…" /><Hint>Press one to answer.</Hint></Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad><Title>Pick Claude Code’s colors</Title><Opt t="Dark" d="Matches your app" /><Opt t="Light" /><More>5 more, for color-blind and older screens</More></Pad></Card></PendingAskBubble>
  </Stack>
);
const Rad = ({ t, d, on = false }: { t: string; d?: string; on?: boolean }) => <div className="flex items-start gap-2"><Radio checked={on} onChange={() => {}} /><span className="text-sm text-fg">{t}{d && <span className="block text-xs text-fg-dim">{d}</span>}</span></div>;
export const QuestionSteps = () => (
  <Stack>
    <PendingAskBubble><Card><Pad><Hint>Question 1 of 2</Hint><Title>What color for the walls?</Title><Rad t="Blue" d="Calm and bright" on /><Rad t="Red" d="Warm and bold" /><Rad t="Something else…" /><div className="flex justify-end gap-2"><Button size="sm" variant="secondary">Skip</Button><Button size="sm">Next</Button></div></Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad><Title>Pick Claude Code’s colors</Title><Rad t="Dark" d="Matches your app" on /><Rad t="Light" /><More>5 more, for color-blind and older screens</More><div className="flex justify-end"><Button size="sm">Continue</Button></div></Pad></Card></PendingAskBubble>
  </Stack>
);
export const QuestionTiles = () => (
  <Stack>
    <PendingAskBubble><Card><Pad><Title>What color for the walls?</Title><div className="grid grid-cols-3 gap-2"><Opt t="Blue" d="Calm and bright" on /><Opt t="Red" d="Warm and bold" /><Opt t="Other" d="Type your own" /></div><div className="flex justify-end"><Button size="sm">Send answer</Button></div></Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad><Title>Pick Claude Code’s colors</Title><div className="grid grid-cols-3 gap-2"><Opt t="Dark" d="Matches your app" on /><Opt t="Light" /><Opt t="More…" d="5 others" /></div><div className="flex justify-end"><Button size="sm">Continue</Button></div></Pad></Card></PendingAskBubble>
  </Stack>
);

const Said = ({ children, by }: { children: ReactNode; by?: string }) => <PendingAskBubble><Card><div className="px-3 py-2 flex items-start gap-2"><CheckIcon className="w-4 h-4 mt-0.5 text-fg-dim" /><div className="text-sm text-fg break-all">{children}{by && <Hint>{by}</Hint>}</div><span className="ml-auto pt-1"><ChevronIcon /></span></div></Card></PendingAskBubble>;
export const WordsApp = () => <Stack><Said>Searched for “price” and read cart.ts</Said><Said by="In the assistant’s words">Regenerate the price list</Said></Stack>;
export const WordsAssistant = () => <Stack><Said by="In the assistant’s words">Check cart pricing logic</Said><Said>Ran <span className="font-mono text-xs">cd ~/site && ./tools/regen.sh --all --no-cache</span></Said></Stack>;
export const WordsAi = () => <Stack><Said>Looked for how the cart works out its prices</Said><Said>Rebuilt the full price list from scratch</Said></Stack>;

const AskHead = () => <><Title>Install “date-fns”?</Title><Code>npm install date-fns</Code></>;
export const ButtonsReason = () => (
  <Stack>
    <PendingAskBubble><Card><Pad><AskHead /><Answers /></Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad><AskHead />
      <div className="border border-edge rounded-lg px-2 py-1.5 flex items-center text-xs text-fg-dim">What should it do instead? (optional)<span className="ml-auto flex gap-2"><Button size="sm" variant="secondary">Back</Button><Button size="sm">Send No</Button></span></div></Pad></Card></PendingAskBubble>
  </Stack>
);
export const ButtonsPlain = () => (
  <Stack>
    <PendingAskBubble><Card><Pad><AskHead /><Answers /></Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad><AskHead /><Line icon={<FailIcon className="w-3.5 h-3.5" />}>You said no</Line></Pad></Card></PendingAskBubble>
  </Stack>
);
const MenuRow = () => <div className="flex justify-end gap-2 pt-1"><Button size="sm" variant="secondary">No</Button><Button size="sm">Yes, once <ChevronIcon className="w-3 h-3" /></Button></div>;
export const ButtonsMenu = () => (
  <Stack>
    <PendingAskBubble><Card><Pad><AskHead /><MenuRow /></Pad></Card></PendingAskBubble>
    <PendingAskBubble><Card><Pad><AskHead /><MenuRow />
      <div className="flex justify-end"><div className="border border-edge rounded-lg bg-canvas px-3 py-2 space-y-1.5 text-xs text-fg"><p>Yes, once</p><p>Yes, for this chat</p><p>Always in this project</p><p>No, and say why</p></div></div></Pad></Card></PendingAskBubble>
  </Stack>
);
