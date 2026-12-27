// The window's side of a tab swap for tests that need a real message box without the whole app: a tab list and a selection, driven by the
// real hook (components/mesh/use-tab-replaced.ts) and the one event the main process sends.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChatProvider } from '../../src/renderer/state/chat-context';
import { SkillProvider } from '../../src/renderer/state/skill-context';
import InputBar, { type InputBarHandle } from '../../src/renderer/components/InputBar';
import { useTabReplaced } from '../../src/renderer/components/mesh/use-tab-replaced';
import { chooseAfterDestroyedHere } from '../../src/renderer/state/swap-tab';
import { syncTabs } from '../../src/renderer/state/chat-draft';

export interface TabApi {
  /** A session is announced; `replaces` = SessionInfo.replacesTab. */
  create(id: string, replaces?: string): void;
  /** `session:replaced`. */
  replaced(oldId: string, newId: string, chat?: string): void;
  /** The session here ended because the chat moved: the tab stays. */
  ended(id: string): void;
  /** An ordinary end of a tab (`session:destroyed`). */
  destroyed(id: string): void;
  select(id: string): void;
}
export let tabs: TabApi;

export function TabHarness({ only }: { only?: boolean }) {
  const box = useRef<InputBarHandle>(null);
  const [ids, setIds] = useState<string[]>(only ? ['X'] : ['X', 'Y']);
  const [sel, setSel] = useState<string | null>('Y');
  const idsRef = useRef(ids); idsRef.current = ids;
  const emit = useRef<(o: string, n: string, c?: string) => void>(() => {});
  const registry = useMemo(() => ({ has: (id: string) => idsRef.current.includes(id), get: () => ({ sessions: idsRef.current.map((id) => ({ id })), moved: new Set<string>() }) }), []);
  Object.assign((window as any).claude, { off: () => {}, on: { ...(window as any).claude.on, sessionReplaced: (cb: typeof emit.current) => { emit.current = cb; return cb; } } });
  const endTabRef = useRef((_id: string, _code: number, _focus?: string | null) => {});
  const hook = useTabReplaced({ registry: registry as any, dispatch: () => {}, inputBarRef: box, refill: () => {}, endTabRef, showList: () => {} });
  endTabRef.current = useCallback((id: string, _code: number, focus?: string | null) => {
    hook.onEnding(id, () => {});
    const remaining = idsRef.current.filter((x) => x !== id);
    idsRef.current = remaining;
    setIds(remaining);
    setSel((cur) => chooseAfterDestroyedHere({ destroyedId: id, currentId: cur, remainingIds: remaining, focusSessionId: focus ?? null }));
  }, [hook]);
  useEffect(() => { syncTabs(ids); }, [ids]);
  tabs = {
    create: (id, replaces) => { const takesPlace = hook.onCreated({ id, replacesTab: replaces }); idsRef.current = [...idsRef.current, id]; setIds(idsRef.current); if (!takesPlace) setSel(id); },
    replaced: (oldId, newId, chat) => emit.current(oldId, newId, chat),
    ended: (id) => emit.current(id, ''),
    destroyed: (id) => endTabRef.current(id, 0),
    select: setSel,
  };
  return <ChatProvider><SkillProvider><span data-testid="sel">{sel}</span>{ids.length > 0 && sel ? <InputBar ref={box} sessionId={sel} provider="native" /> : <p>No active session</p>}</SkillProvider></ChatProvider>;
}
