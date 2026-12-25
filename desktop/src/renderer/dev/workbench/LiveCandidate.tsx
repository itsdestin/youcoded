// One compare-registry candidate alone on the page, with no chrome: the live pane a review deck embeds.
// 
//   ?mode=workbench&child=1&view=live&surface=<id>&round=<n>&candidate=<id>&theme=<slug>
// 
// `child=1` is required, or the workbench renders its toolbar frame instead.
import React from 'react';
import { COMPARE_SURFACES } from './compare/registry';
import { CandidateBoundary } from './compare/CandidateBoundary';
import { Frame, paneWidthRange } from './compare/Frame';
import { findCandidate } from './compare/lookup';
import { useTheme } from '../../state/theme-context';

/** The deck's loopback port is unknown at build time, so allowed origins are matched by shape. */
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

function Problem({ what, asked, available }: { what: string; asked: string; available: string[] }) {
  // The deck cannot check the name it asked for, so only this route can say what went wrong and list
  // the names that work.
  return (
    <div className="h-screen w-screen bg-canvas text-fg flex items-center justify-center p-8">
      <div className="max-w-lg text-sm">
        <p className="font-medium mb-2">No {what} called “{asked || '(none given)'}”.</p>
        <p className="text-fg-2 mb-3">The review deck names candidates by hand; this one does not exist in the registry on this branch.</p>
        <p className="text-2xs uppercase tracking-wider text-fg-muted mb-1">{available.length === 1 ? 'The one that exists' : 'The ones that exist'}</p>
        <ul className="text-2xs text-fg-2 leading-relaxed">
          {available.map((a) => <li key={a}><code>{a}</code></li>)}
        </ul>
      </div>
    </div>
  );
}

function Index() {
  // No ?surface → browse. The boot check uses this route too, so renaming a candidate cannot break it.
  const base = '?mode=workbench&child=1&view=live';
  return (
    <div className="h-screen w-screen bg-canvas text-fg overflow-auto p-8">
      <h1 className="text-sm font-medium mb-1">Live candidates</h1>
      <p className="text-2xs text-fg-muted mb-6">
        One authored candidate per page, no chrome — what a review deck embeds as a live pane.
      </p>
      {COMPARE_SURFACES.map((s) => (
        <section key={s.id} className="mb-6">
          <h2 className="text-xs text-fg mb-0.5"><code>{s.id}</code> <span className="text-fg-muted">· {s.label}</span></h2>
          <p className="text-3xs text-fg-muted mb-2">{s.question}</p>
          {s.rounds.map((r) => (
            <p key={r.n} className="text-2xs text-fg-2 mb-1">
              <span className="text-fg-muted">R{r.n}</span>{' '}
              {r.candidates.map((c, i) => (
                <React.Fragment key={c.id}>
                  {i > 0 && <span className="text-fg-faint"> · </span>}
                  <a className="text-link hover:underline" href={`${base}&surface=${encodeURIComponent(s.id)}&round=${r.n}&candidate=${encodeURIComponent(c.id)}`}>
                    {c.id}
                  </a>
                </React.Fragment>
              ))}
            </p>
          ))}
        </section>
      ))}
    </div>
  );
}

export function LiveCandidate() {
  const q = new URLSearchParams(location.search);
  const surfaceId = q.get('surface');
  const found = React.useMemo(
    () => findCandidate(surfaceId, q.get('round'), q.get('candidate')),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [surfaceId, q.get('round'), q.get('candidate')],
  );
  const wrap = React.useRef<HTMLDivElement>(null);
  const { theme: activeTheme, themeApplied } = useTheme();
  React.useEffect(() => {
    // The deck cannot certify a themed preview from the size report (the first render may still wear the
    // URL's theme). This counter advances after ThemeProvider writes the new theme to the DOM.
    if (!found.ok || themeApplied === 0 || window.parent === window
        || document.documentElement.getAttribute('data-theme') !== activeTheme) return;
    window.parent.postMessage({ type: 'youcoded:pane-theme', theme: activeTheme, candidate: found.candidate.id }, '*');
  }, [found, activeTheme, themeApplied]);

  // How wide the design is drawn. A fixed surface is its number; a fluid one starts at `min` until the
  // deck (`youcoded:pane-width`) tells it the width, since the pane cannot see the page it sits in.
  const range = React.useMemo(
    () => paneWidthRange(found.ok ? found.surface.paneWidth : undefined),
    [found],
  );
  const [askedWidth, setAskedWidth] = React.useState<number | null>(null);
  // The deck sizes and is told the WHOLE pane, padding included; the design is that minus the padding.
  const PANE_PAD = 2 * 12;
  const width = askedWidth === null
    ? range.min
    : Math.max(range.min, Math.min(range.max, askedWidth - PANE_PAD));

  // The pane reports its own size: a width guessed in the deck spec clips the design silently.
  // `candidate` rides along so a deck with four panes can tell them apart.
  React.useEffect(() => {
    const el = wrap.current;
    if (!el || window.parent === window) return;
    const report = () => window.parent.postMessage(
      { type: 'youcoded:pane-height',
        height: Math.ceil(el.getBoundingClientRect().height),
        width: Math.ceil(el.getBoundingClientRect().width),
        // Equal for a fixed surface.
        minWidth: range.min + PANE_PAD,
        maxWidth: range.max + PANE_PAD,
        candidate: q.get('candidate') },
      // '*' carries no secret: a mock-up's size is not information, and the deck's port is unknown.
      '*',
    );
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    return () => ro.disconnect();
  }, [found, range]);   // eslint-disable-line react-hooks/exhaustive-deps

  // The deck sets a fluid pane's width by message.
  React.useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!LOOPBACK.test(e.origin)) return;
      const d = e.data as { type?: string; width?: number } | null;
      if (!d || d.type !== 'youcoded:pane-width' || typeof d.width !== 'number' || !(d.width > 0)) return;
      setAskedWidth(d.width);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // The deck changes theme by message, never by reloading.
  React.useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!LOOPBACK.test(e.origin)) return;
      const d = e.data as { type?: string; theme?: string } | null;
      if (!d || d.type !== 'youcoded:theme' || typeof d.theme !== 'string') return;
      // Not a new address: a reload restarts the animation and loses what the reviewer set up.
      // Same live-swap path as the landing page's embed.
      (window as any).__workbenchAppearanceSync?.({ theme: d.theme });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Paint <html>, not only the wrapper: the wrapper hugs its content, so opened on its own tab a dark
  // candidate would sit on browser-default white.
  React.useEffect(() => {
    const el = document.documentElement;
    const before = el.style.background;
    el.style.background = 'var(--canvas)';
    return () => { el.style.background = before; };
  }, []);

  if (!surfaceId) return <Index />;
  if (!found.ok) return <Problem what={found.level} asked={found.asked} available={found.available} />;

  const { surface, candidate } = found;
  // No header, label or border: the deck draws the caption. p-3 keeps a rounded panel's corners from
  // being sliced by the pane's square edge; it is inside the measured wrapper.
  const pane = (
    <div ref={wrap} className="inline-block bg-canvas text-fg p-3">
      <CandidateBoundary label={`${surface.id} · ${candidate.id}`}>
        <Frame frame={surface.frame} width={width}>{candidate.render()}</Frame>
      </CandidateBoundary>
    </div>
  );
  // Embedded, the wrapper must shrink-wrap (its size is the pane's size). On its own tab, centre it.
  if (window.parent !== window) return pane;
  return <div className="min-h-screen w-full bg-canvas flex items-center justify-center p-6">{pane}</div>;
}
