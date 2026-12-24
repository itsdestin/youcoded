// The friends panel above the Games list: everything social lives here; a game's page only
// keeps people, records and Challenge. Folded by default.
import { useEffect, useRef, useState } from 'react';
import { useGameState } from '../../state/game-context';
import { signInFailureText, useAccount } from '../../state/account-context';
import { statusLabel, type FriendRowData, type SocialState } from './friends-data';
import { useFriends } from './useFriends';
import { useScrollFade } from '../../hooks/useScrollFade';
import { useClockText } from '../../hooks/useSecondsTick';
import { Button, CARD_LEVEL_1, Callout, ChevronDown, Dialog, ErrorState, FieldError, InputGroup, LoadingState, Menu, MenuRadioItem, Pill, PillButton, SectionLabel } from '../ui';
import { workbenchFriendsOpen } from '../../workbench-mode';
import { useScreenOpen } from '../../shoot-mode';
import { deviceNoun } from '../../platform';

interface Props {
  incognito?: boolean;
  onToggleIncognito?: () => void;
  /** friends-data.ts `socialState`, computed by the shell so this and the game tiles agree. */
  social: SocialState;
  onRetry: () => void;
}

export default function FriendsPanel(props: Props) {
  const { signedIn } = useAccount();
  return (
    <section>
      <SectionLabel className="mb-2">Friends</SectionLabel>
      {!signedIn ? <SignInCard />
        : props.social === 'offline' || props.social === 'server' ? <ConnectionErrorCard social={props.social} onRetry={props.onRetry} />
        : <FriendsCard {...props} />}
    </section>
  );
}

function SignInCard() {
  const { signInPending, signInError, startSignIn, cancelSignIn } = useAccount();
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-2.5`}>
      <p className="text-xs text-fg-2">Sign in to play with friends and put your scores on the board.</p>
      <Button onClick={() => { void startSignIn(); }} disabled={signInPending} className="w-full">
        {signInPending ? 'Signing in…' : 'Sign in'}
      </Button>
      {signInPending && <Button variant="secondary" className="w-full" onClick={cancelSignIn}>Cancel</Button>}
      {signInError && !signInPending && (
        <FieldError as="p">{signInFailureText(signInError)}</FieldError>
      )}
    </div>
  );
}

/**
 * No internet / server down replaces the whole card with one notice, no title. "No internet"
 * only when the computer reports no network; otherwise say WHERE it failed, never a guess.
 */
function ConnectionErrorCard({ social, onRetry }: { social: 'offline' | 'server'; onRetry: () => void }) {
  const offline = social === 'offline';
  return (
    <Callout tone={offline ? 'warning' : 'danger'} actions={<Button variant="primary" size="sm" onClick={onRetry}>Try again</Button>}>
      {offline
        ? `No internet connection. Your friends, Connect 4 and Chess come back when this ${deviceNoun()} reconnects; Flappy and 2048 still play.`
        : "Can't reach the game server. Your friends, Connect 4 and Chess are unavailable until it answers; Flappy and 2048 still play."}
    </Callout>
  );
}

/** The status pill is itself the button (shared `Menu`). */
function SelfStatus({ incognito, connected, onToggleIncognito }: { incognito?: boolean; connected: boolean; onToggleIncognito?: () => void }) {
  const [open, setOpen] = useState(false);
  const label = incognito ? 'Incognito' : connected ? 'Online' : 'Connecting…';
  const tone = !incognito && connected ? 'ok' : 'neutral';
  if (!onToggleIncognito) return <Pill tone={tone} dot>{label}</Pill>;
  const pick = (hide: boolean) => { if (hide !== !!incognito) onToggleIncognito(); };
  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      label="Your status"
      className="min-w-60"
      trigger={(
        <PillButton tone={tone} dot open={open} onClick={() => setOpen((o) => !o)} aria-label={`Your status: ${label}`}>
          {label}
        </PillButton>
      )}
    >
      <MenuRadioItem checked={!incognito} onSelect={() => pick(false)} hint="Friends see you and can challenge you">Online</MenuRadioItem>
      <MenuRadioItem checked={!!incognito} onSelect={() => pick(true)} hint="Hidden from friends; no challenges">Incognito</MenuRadioItem>
    </Menu>
  );
}

/** Its own button, so it never wraps the status pill. */
function FoldToggle({ open, onToggle, count }: { open: boolean; onToggle: () => void; count: number }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-label={open ? 'Hide friends' : `Show all ${count} friends`}
      className="shrink-0 w-7 h-7 flex items-center justify-center rounded-md text-fg-muted hover:text-fg-2 hover:bg-inset transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? 'rotate-180' : ''}`} strokeWidth={2.5} />
    </button>
  );
}


function FriendsCard({ incognito, onToggleIncognito, social }: Props) {
  const state = useGameState();
  const { user } = useAccount();
  const f = useFriends();
  const [open, setOpen] = useState(workbenchFriendsOpen);
  const myName = user?.display_name || user?.login || 'You';
  const online = f.merged.filter((r) => r.online);
  const requests = f.incoming.length;
  const requestText = requests ? ` · ${requests} ${requests === 1 ? 'request' : 'requests'}` : '';
  const total = `${f.merged.length} ${f.merged.length === 1 ? 'friend' : 'friends'}`;

  // Incognito connects HIDDEN, so the online count is real only once the server confirmed it;
  // never invent a number. Each line says what actually happened (cannot hide yet, retrying,
  // still opening).
  const hiddenConnected = social === 'incognito' && state.connected;
  const summary = !f.loaded ? (f.friendsError ? "Couldn't load your friends" : 'Loading your friends…')
    : f.merged.length === 0 ? `No friends yet${requestText}`
    : hiddenConnected ? `${online.length} of ${total} online · they can't see you${requestText}`
    : social === 'incognito' && state.hiddenBlocked === 'unsupported' ? `${total} · the game server can't hide you yet, so who's online isn't shown${requestText}`
    : social === 'incognito' && state.hiddenBlocked === 'unreachable' ? `${total} · couldn't check who's online — trying again${requestText}`
    : social === 'incognito' ? `${total} · connecting…${requestText}`
    : social === 'connecting' ? `${total} · connecting…${requestText}`
    : `${online.length} of ${total} online${requestText}`;

  return (
    <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-2`} data-friends-card>
      <div className="flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 min-w-0" data-centres-agree="your name and status">
            <span className="text-sm font-medium text-fg truncate min-w-0">{myName}</span>
            <SelfStatus incognito={incognito} connected={state.connected} onToggleIncognito={onToggleIncognito} />
          </div>
          <p className="text-2xs text-fg-muted truncate">{summary}</p>
        </div>
        <FoldToggle open={open} onToggle={() => setOpen((o) => !o)} count={f.merged.length} />
      </div>
      {open && <PeopleList f={f} known={social === 'online' || hiddenConnected} />}
    </div>
  );
}

/** The box every person sits in. `onClick` makes the whole box the button. */
function PersonBox({ name, pill, sub, right, error, onClick, children }: {
  name: string; pill?: React.ReactNode; sub?: React.ReactNode; right?: React.ReactNode;
  error?: string; onClick?: () => void; children?: React.ReactNode;
}) {
  const line = (
    <div className="flex items-center gap-2 min-h-8" data-centres-agree="friend row">
      <div className="flex-1 min-w-0 text-left">
        <NameWithPill name={name} pill={pill} />
        {sub && <div className="text-2xs text-fg-muted truncate">{sub}</div>}
      </div>
      {right}
      {onClick && (
        <svg className="w-4 h-4 text-fg-muted shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
        </svg>
      )}
    </div>
  );
  return (
    <li className={`${CARD_LEVEL_1} px-3 py-1.5 flex flex-col gap-1.5`}>
      {onClick
        ? <button type="button" onClick={onClick} className="w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent" aria-label={`${name} — details`}>{line}</button>
        : line}
      {children}
      {error && <FieldError as="p" size="2xs">{error}</FieldError>}
    </li>
  );
}

function PeopleList({ f, known }: { f: ReturnType<typeof useFriends>; known: boolean }) {
  const [adding, setAdding] = useState(false);
  const first = f.merged[0]?.id ?? null;
  const [focus, setFocus] = useState<string | null>(null);
  // Photo-only: shoot opens the details popup by name.
  useScreenOpen('chat/games/friend', () => { if (first) setFocus(first); });

  // "Last seen 5m ago" counts up while you watch: re-renders only when one of the lines changes.
  useClockText(true, (now) => f.merged.map((r) => statusLabel(r, now)).join('|'));
  const listRef = useRef<HTMLUListElement>(null);
  useScrollFade(listRef);
  const people = f.incoming.length + f.merged.length + f.outgoing.length;
  const focused = f.merged.find((r) => r.id === focus) ?? null;
  const unfriend = (id: string) => f.runMutation(() => window.claude.social.unfriend(id), id, "Couldn't unfriend — try again");
  const block = (id: string) => f.runMutation(() => window.claude.social.block(id), id, "Couldn't block — try again");

  return (
    <div className="relative">
      <ul
        ref={listRef}
        className="scroll-mask overflow-y-auto scrollbar-none max-h-72 overscroll-contain pb-14 flex flex-col gap-2"
        // 52 = the button zone's top edge.
        style={{ ['--scroll-mask-under' as string]: '52px' }}
        aria-label="Your friends"
      >
        {f.incoming.map((req) => (
          <PersonBox
            key={req.id}
            name={req.from.display_name}
            sub="Wants to be your friend"
            error={f.rowError[req.id]}
            right={(
              <div className="flex items-center gap-1.5 shrink-0" data-parts-agree="friend request buttons">
                <Button variant="secondary" size="sm" onClick={() => f.runMutation(() => window.claude.social.declineRequest(req.id), req.id, "Couldn't decline — try again")} disabled={f.pendingRows.has(req.id)}>Decline</Button>
                <Button size="sm" onClick={() => f.runMutation(() => window.claude.social.acceptRequest(req.id), req.id, "Couldn't accept — try again")} disabled={f.pendingRows.has(req.id)}>Accept</Button>
              </div>
            )}
          />
        ))}
        {f.merged.map((row) => {
          const pill = known ? <PresencePill row={row} /> : undefined;
          const lastSeen = !row.online && row.lastSeenAt ? statusLabel(row, Date.now()) : undefined;
          return <PersonBox key={row.id} name={row.name} pill={pill} sub={lastSeen} error={f.rowError[row.id]} onClick={() => setFocus(row.id)} />;
        })}
        {f.outgoing.map((req) => (
          <PersonBox
            key={req.id}
            name={req.to.display_name}
            pill={<Pill>Request sent</Pill>}
            error={f.rowError[req.id]}
            right={<Button variant="secondary" size="sm" onClick={() => f.runMutation(() => window.claude.social.cancelRequest(req.id), req.id, "Couldn't cancel — try again")} disabled={f.pendingRows.has(req.id)} className="shrink-0">Cancel</Button>}
          />
        ))}
        {f.requestsError && (
          <li><ErrorState variant="inline" message={`Couldn't load your friend requests: ${f.requestsError}`} onRetry={() => { void f.refresh(); }} /></li>
        )}
        {people === 0 && (
          f.loaded
            ? <li className="px-1 py-1.5 text-xs text-fg-muted">No friends yet. Add someone by their handle and they show up here.</li>
            : f.friendsError
              ? <li><ErrorState variant="inline" message={`Couldn't load your friends: ${f.friendsError}`} onRetry={() => { void f.refresh(); }} /></li>
              : <li><LoadingState what="your friends" variant="inline" /></li>
        )}
      </ul>
      <div className="absolute inset-x-0 bottom-0 pt-2">
        {adding
          ? <AddFriend refresh={f.refresh} autoFocus onCancel={() => setAdding(false)} />
          : <Button className="w-full" onClick={() => setAdding(true)}>Add a friend</Button>}
      </div>
      <FriendDetails
          row={focused}
          pending={focused ? f.pendingRows.has(focused.id) : false}
          known={known}
          onClose={() => setFocus(null)}
          onUnfriend={() => { if (focused) { void unfriend(focused.id); setFocus(null); } }}
          onBlock={() => { if (focused) { void block(focused.id); setFocus(null); } }}
        />
    </div>
  );
}

/** Block is consequence-gated: a plain-language confirm, and only its red button acts. */
const BLOCK_WARNING = 'Blocking removes this friend, cancels pending requests, and hides you from each other. You can unblock later in Settings → Account.';

function FriendDetails({ row, pending, known, onClose, onUnfriend, onBlock }: {
  row: FriendRowData | null; pending: boolean; known: boolean;
  onClose: () => void; onUnfriend: () => void; onBlock: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  useEffect(() => { setConfirming(false); }, [row?.id]);
  return (
    <Dialog open={!!row} onClose={onClose} title="Friend details" size="prompt" screen="chat/games/friend">
      {row && (
        <div className={`${CARD_LEVEL_1} p-3 flex flex-col gap-3`}>
          <div>
            <NameWithPill name={row.name} pill={known ? <PresencePill row={row} /> : undefined} />
            <p className="text-2xs text-fg-muted truncate">
              {row.handle ? `@${row.handle}` : 'No handle'}
              {!row.online && row.lastSeenAt ? ` · ${statusLabel(row, Date.now())}` : ''}
            </p>
          </div>
          {confirming ? (
            <Callout tone="danger">
              <p className="mb-2">{BLOCK_WARNING}</p>
              <div className="flex flex-col gap-2">
                <Button variant="danger" className="w-full" onClick={onBlock} disabled={pending}>Block {row.name}</Button>
                <Button variant="secondary" className="w-full" onClick={() => setConfirming(false)}>Cancel</Button>
              </div>
            </Callout>
          ) : (
            <div className="flex flex-col gap-2">
              <Button variant="secondary" className="w-full" onClick={onUnfriend} disabled={pending}>Unfriend</Button>
              <Button variant="secondary" className="w-full" onClick={() => setConfirming(true)}>Block…</Button>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}

export function PresencePill({ row }: { row: FriendRowData }) {
  const label = row.online ? (row.online.status === 'in-game' ? 'In game' : 'Online') : 'Offline';
  return <Pill tone={row.online ? 'ok' : 'neutral'} dot>{label}</Pill>;
}

/** WHY `h-5` on both: name and pill share one centred 20px row. Exported for the game page. */
export function NameWithPill({ name, pill }: { name: string; pill?: React.ReactNode }) {
  return (
    // shoot checks the two share a centre line.
    <span className="flex items-center gap-2 min-w-0 h-5" data-name-pill data-centres-agree="name and pill">
      <span className="text-sm leading-5 text-fg truncate min-w-0">{name}</span>
      {pill && <span className="flex items-center h-5 shrink-0">{pill}</span>}
    </span>
  );
}

/** Add a friend by exact handle. */
function AddFriend({ refresh, autoFocus, onCancel }: { refresh: () => Promise<void>; autoFocus?: boolean; onCancel?: () => void }) {
  const [handle, setHandle] = useState('');
  const [feedback, setFeedback] = useState<{ text: string; ok: boolean } | null>(null);
  // A double-tap must not spend the daily request cap twice.
  const [pending, setPending] = useState(false);

  const submit = async () => {
    const h = handle.trim();
    if (!h || pending) return;
    setPending(true);
    try {
      const res = await window.claude.social.sendRequest(h);
      if (res.ok) {
        setFeedback({ text: res.value.status === 'friends' ? `You're now friends with @${h}` : 'Request sent', ok: true });
        setHandle('');
        await refresh();
        return;
      }
      // 404 = unknown or blocked handle (same message, so neither is revealed). 429 = daily cap.
      const text =
        res.status === 404 ? 'No one has that handle' :
        res.status === 429 ? 'Daily request limit reached — try tomorrow' :
        res.status === 400 ? (res.message || "That request can't be sent") :
        (res.message || 'Could not send the request. Try again.');
      setFeedback({ text, ok: false });
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <InputGroup size="md" className="flex-1 min-w-0">
          <InputGroup.Field
            type="text"
            aria-label="Friend's handle"
            value={handle}
            autoFocus={autoFocus}
            // Handles are lowercase; the Worker's lookup is exact.
            onChange={(e) => setHandle(e.target.value.toLowerCase())}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submit();
              if (e.key === 'Escape' && onCancel) { e.stopPropagation(); onCancel(); }
            }}
            placeholder="Add a friend by their handle"
          />
          <Button size="sm" onClick={() => void submit()} disabled={!handle.trim() || pending} aria-label="Send friend request">
            Add
          </Button>
        </InputGroup>
        {onCancel && <Button variant="secondary" size="sm" onClick={onCancel} className="shrink-0">Cancel</Button>}
      </div>
      {feedback && (
        feedback.ok
          ? <p className="text-xs text-fg-muted px-1">{feedback.text}</p>
          : <FieldError as="p" size="2xs">{feedback.text}</FieldError>
      )}
    </div>
  );
}

