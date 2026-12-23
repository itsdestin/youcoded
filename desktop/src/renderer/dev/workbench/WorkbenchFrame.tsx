import React from 'react';
import { WorkbenchToolbar } from './WorkbenchToolbar';
import { getLatency } from './mock-shim';

// A phone width inside the 639.98px breakpoint (use-narrow-viewport.ts).
const NARROW_WIDTH = 390;

/** Workbench chrome plus the app under review.
 * 
 * An iframe, not a narrower div: `useNarrowViewport()` matches the VIEWPORT, so a narrow wrapper would
 * leave every media-query layout wide. The iframe has its own window and boots like a standalone app.
 * 
 * `scenario` and `latency` ride on its URL: the shim reads them at module init, in the iframe's own
 * module instance. */
export function WorkbenchFrame() {
  const [narrow, setNarrow] = React.useState(false);
  const [view, setView] = React.useState(
    () => new URLSearchParams(location.search).get('view') ?? 'app',
  );

  // Carry settings into the child; child=1 routes it straight to the app or gallery.
  const src = React.useMemo(() => {
    const params = new URLSearchParams(location.search);
    const child = new URLSearchParams();
    child.set('mode', 'workbench');
    child.set('child', '1');
    child.set('view', view);
    child.set('scenario', params.get('scenario') ?? 'default');
    child.set('latency', String(getLatency()));
    // `?stressRows=N` must reach the fixture factory, which reads the child's URL.
    const stressRows = params.get('stressRows');
    if (stressRows) child.set('stressRows', stressRows);
    // Forward every other param verbatim: an unforwarded review selector is dropped silently. The keys set
    // above are never overwritten.
    for (const [key, value] of params) {
      if (!child.has(key)) child.set(key, value);
    }
    return `${location.pathname}?${child.toString()}`;
  }, [view]);

  return (
    <div className="h-screen w-screen flex flex-col bg-well">
      <WorkbenchToolbar
        narrow={narrow}
        onNarrow={setNarrow}
        view={view}
        onView={setView}
      />
      <div className="flex-1 min-h-0 flex justify-center overflow-hidden">
        <iframe
          // Remount on width change: the app reads the viewport on first render only. `view` remounts too.
          key={`${view}-${narrow ? 'narrow' : 'wide'}`}
          title="YouCoded (workbench)"
          src={src}
          className="h-full border-0 bg-canvas"
          style={{ width: narrow ? NARROW_WIDTH : '100%' }}
        />
      </div>
    </div>
  );
}
