// The Resume search box looking inside chats: asks the computer after a short pause in typing, and asks again while
// older chats are still being read.
import { useEffect, useMemo, useState } from 'react';
import { contentQueryTerms, type ContentHit, type PartialContentHit } from '../../../shared/content-search-types';

const DEBOUNCE_MS = 200;
const BUILDING_RECHECK_MS = 2000;
const STALE_RECHECK_MS = 6000;
const NO_HITS: ReadonlyMap<string, ContentHit> = new Map();

const NO_PARTIALS: readonly PartialContentHit[] = [];

interface Answer { query: string; hits: ReadonlyMap<string, ContentHit>; partials?: readonly PartialContentHit[]; building: boolean; error: string | null }
const NONE: Answer = { query: '', hits: NO_HITS, building: false, error: null };

export function useContentSearch(search: string, open: boolean) {
  const parsed = useMemo(() => contentQueryTerms(search), [search]);
  const query = open && parsed && typeof window.claude?.chatsearch?.search === 'function' ? parsed.phrase : '';
  const [answer, setAnswer] = useState<Answer>(NONE);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!query) { setAnswer(NONE); return; }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    let rechecked = false;
    const ask = async () => {
      try {
        const res = await window.claude.chatsearch.search(query);
        if (cancelled) return;
        if (!res?.ok) { setAnswer({ query, hits: NO_HITS, building: false, error: res?.error ?? '' }); return; }
        setAnswer({ query, hits: new Map(res.hits.map((h) => [h.id, h])), partials: res.partials, building: res.building, error: null });
        if (res.building) timer = setTimeout(ask, BUILDING_RECHECK_MS);
        else if (res.stale && !rechecked) { rechecked = true; timer = setTimeout(ask, STALE_RECHECK_MS); }
      } catch (e) {
        if (cancelled) return;
        // An older computer cannot search inside chats: names still match, and there is nothing to retry.
        const unsupported = (e as { code?: unknown } | null)?.code === 'REMOTE_UNSUPPORTED';
        setAnswer({ query, hits: NO_HITS, building: false, error: unsupported ? null : e instanceof Error ? e.message : '' });
      }
    };
    timer = setTimeout(ask, DEBOUNCE_MS);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, attempt]);

  // While more is being typed (or deleted), the last answer stays up, so rows do not blink out between letters.
  const usable = !!query && !!answer.query && (query.startsWith(answer.query) || answer.query.startsWith(query));
  const answered = !!query && answer.query === query;
  return {
    hits: usable ? answer.hits : NO_HITS,
    partials: (usable && answer.partials) || NO_PARTIALS,
    terms: parsed?.terms ?? [],
    pending: !!query && !answered,
    building: usable && answer.building,
    /** Null: no failure. '' : failed without saying why. */
    error: answered ? answer.error : null,
    retry: () => { setAnswer(NONE); setAttempt((a) => a + 1); },
  };
}
