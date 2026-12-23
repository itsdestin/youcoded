import { useMemo, useSyncExternalStore } from 'react';
import { ANCHOR_SKIP_ATTR } from '../comments/anchor-skip';

type Katex = typeof import('katex').default;

let katex: Katex | null = null;
let loading = false;
const listeners = new Set<() => void>();

function subscribe(changed: () => void): () => void {
  listeners.add(changed);
  if (!katex && !loading) {
    loading = true;
    void import('./katex-loader').then(
      (m) => { katex = m.default; listeners.forEach((l) => l()); },
      // benign: the formula stays as its source text, and the next one on screen tries again.
      () => { loading = false; },
    );
  }
  return () => { listeners.delete(changed); };
}
const snapshot = () => katex;

/** The formula as markup, or null when it should stay as written. Never KaTeX's red error text. */
export function typeset(engine: Katex, source: string, display: boolean): string | null {
  let blocked = false;
  try {
    const html = engine.renderToString(source.slice(2, -2).trim(), {
      displayMode: display,
      throwOnError: true,
      // Model-written text: no links, images or raw attributes. KaTeX would draw a refused command in red,
      // so remember it was asked for and show the source instead.
      trust: () => { blocked = true; return false; },
      strict: 'ignore',
      // Caps a formula that asks for a metres-wide box or expands itself forever.
      maxSize: 40,
      maxExpand: 500,
    });
    return blocked ? null : html;
  } catch {
    return null; // benign: a formula KaTeX cannot read is shown as written
  }
}

/** One formula. `source` includes its delimiters. */
export function MathFormula({ source, display }: { source: string; display: boolean }) {
  const engine = useSyncExternalStore(subscribe, snapshot, snapshot);
  const html = useMemo(() => (engine ? typeset(engine, source, display) : null), [engine, source, display]);
  // Same object while the markup is: React 19 rewrites innerHTML for a new object even when the string is equal.
  const inner = useMemo(() => ({ __html: html ?? '' }), [html]);
  const shared = {
    // Copying any part gives the text as written (context-menu/chip-copy.ts).
    'data-copy-path': source,
    'data-math': display ? 'display' : 'inline',
    // Its drawn glyphs are not words of the message: find and comment quotes pass over it.
    'data-message-find-ignore': true,
    [ANCHOR_SKIP_ATTR]: true,
  };
  // A wide display formula scrolls sideways in its own box, as tables and code do.
  const box = display ? 'yc-math block mb-3 last:mb-0 py-1 overflow-x-auto scroll-mask-x' : 'yc-math';
  if (html === null) return <span {...shared} className={display ? `${box} whitespace-pre-wrap` : undefined}>{source}</span>;
  // KaTeX's own output, with trust off: it escapes everything the source says.
  return <span {...shared} className={box} dangerouslySetInnerHTML={inner} />;
}
