import React, { useEffect, useState } from 'react';
import { sanitizeRigSvg } from './sanitize-rig-svg';
import type { MascotCompanion } from '../../themes/theme-types';

interface MascotSceneProps {
  /** Assets already resolved to theme-asset:// URLs. */
  companions: MascotCompanion[];
  reducedEffects: boolean;
  children: React.ReactNode;
}

/**
 * A theme's companions around a still mascot, placed in % with a CSS bob. Ghosts are skipped
 * (they only show with lag). Theme SVG is third-party: sanitized, then inlined so the app's
 * animation classes run.
 */
export function MascotScene({ companions, reducedEffects, children }: MascotSceneProps) {
  const visible = companions.filter((c) => c && !c.ghost && typeof c.asset === 'string');
  const [svgs, setSvgs] = useState<Map<string, string>>(new Map());

  useEffect(() => {
    let alive = true;
    const urls = [...new Set(visible.map((c) => c.asset))];
    Promise.all(
      urls.map((url) =>
        fetch(url)
          .then((r) => r.text())
          .then((text) => [url, sanitizeRigSvg(text)] as const)
          .catch(() => [url, null] as const),
      ),
    ).then((entries) => {
      if (!alive) return;
      const map = new Map<string, string>();
      for (const [url, svg] of entries) if (svg) map.set(url, svg);
      setSvgs(map);
    });
    return () => { alive = false; };
    // Keyed on the joined URLs: the array identity churns with theme state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible.map((c) => c.asset).join('|')]);

  return (
    <div
      className="mascot-scene"
      data-effects-off={reducedEffects ? '1' : '0'}
      style={{ position: 'relative', overflow: 'visible' }}
    >
      {visible.map((c, i) => {
        const svg = svgs.get(c.asset);
        if (!svg) return null;
        const h = c.height ?? c.size;
        const left = 50 + c.dx * 100 - c.size * 50;
        const top = 50 + c.dy * 100 - h * 50;
        const floats = !!c.float && !reducedEffects;
        return (
          <div
            key={`${c.asset}-${i}`}
            className="mascot-comp"
            aria-hidden="true"
            data-float={floats ? '1' : '0'}
            style={{
              position: 'absolute',
              left: `${left}%`,
              top: `${top}%`,
              width: `${c.size * 100}%`,
              height: `${h * 100}%`,
              pointerEvents: 'none',
              // Staggered so siblings do not pulse together.
              ['--bob-pct' as string]: c.float ? `${(c.float / h) * 100}%` : '0%',
              ['--bob-ms' as string]: `${c.floatMs ?? 2000}ms`,
              ['--bob-delay' as string]: `${i * 700}ms`,
            }}
            // sanitize-rig-svg is the security boundary.
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        );
      })}
      {children}
    </div>
  );
}
