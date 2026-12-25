// Facts the context strip and panel must agree on.
import { useEffect, useRef, useState } from 'react';
import type { SessionContext, SessionContextText } from '../state/chat-types';

/** Was something left out at chat start? Outlined instruction file, dropped add-ons, or skills
 *  never listed to the model. A skill being too long is not counted: that happens on use. */
export function wasTrimmed(ctx: SessionContext): boolean {
  return !!(
    ctx.projectInstructions?.truncated
    || ctx.userInstructions?.truncated
    || ctx.projectInstructionFiles?.some(f => f.truncated)
    || ctx.globalInstructionFiles?.some(f => f.truncated)
    // A small model with no skills at all had none left out.
    || (ctx.skillsOffered === false && (ctx.skills?.length ?? 0) > 0)
    || (ctx.droppedMcpServers && ctx.droppedMcpServers.length > 0)
  );
}

type Fetched = { state: 'loading' } | { state: 'error' } | { state: 'ready'; value: SessionContextText };

/** One file's text, fetched when its row opens: shipping all skill text with every session
 *  (and to phones) is too heavy. */
export function useSessionContextText(
  sessionId: string | undefined,
  kind: 'project' | 'user' | 'skill',
  id: string | undefined,
  enabled: boolean,
  /** Bumped by "Try again". */
  attempt = 0,
): Fetched | null {
  const [fetched, setFetched] = useState<Fetched | null>(null);
  // Ignore a late reply, or one file's text lands under another's name.
  const wantRef = useRef(0);

  useEffect(() => {
    if (!enabled || !sessionId) return;
    const want = ++wantRef.current;
    setFetched({ state: 'loading' });
    let live = true;
    void (async () => {
      try {
        const res = await window.claude?.native?.sessionContextText?.(sessionId, kind, id);
        if (!live || want !== wantRef.current) return;
        setFetched(res && 'text' in res ? { state: 'ready', value: res } : { state: 'error' });
      } catch {
        if (live && want === wantRef.current) setFetched({ state: 'error' });
      }
    })();
    return () => { live = false; };
  }, [enabled, sessionId, kind, id, attempt]);

  return fetched;
}
