// The whole buddy on a desktop: mascot, chat and round buttons, placed by the app's own geometry
// (shared/buddy-geometry.ts) over a plain gradient, the chat being the shipping one in an iframe.
// ?mode=workbench&child=1&view=buddy-group[&point=N].

import React, { useEffect, useRef } from 'react';
import { MascotRig, type RigMotion } from '../../../components/mascot/MascotRig';
import { BuddyBarButtons } from '../../../components/buddy/BuddyBarApp';
import { CHAT_SIZE, MASCOT_SIZE, computeGroupLayout, computeBarContentRect } from '../../../../shared/buddy-geometry';

try {
  const t = new URLSearchParams(window.location.search).get('theme');
  if (t) {
    localStorage.setItem('youcoded-theme', t);
    document.documentElement.setAttribute('data-theme', t);
  }
} catch { /* private mode */ }

const DESK = { x: 0, y: 0, width: 900, height: 680 };

export function BuddyGroupScreen() {
  const params = new URLSearchParams(window.location.search);
  const theme = params.get('theme') ?? '';
  const motionRef = useRef<RigMotion>({ vx: 0, vy: 0, dragging: false });
  // ?point=N: rest a pretend pointer on button N, so its explanation shows.
  useEffect(() => {
    const n = Number(params.get('point'));
    const el = n ? document.querySelectorAll('.buddy-bar-btn')[n - 1] : null;
    if (!el) return;
    const t = setTimeout(() => {
      el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
      el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      el.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
      el.dispatchEvent(new MouseEvent('mouseenter'));
    }, 300);
    return () => clearTimeout(t);
  }, []);
  const mascotBounds = { x: 120, y: 540, width: MASCOT_SIZE.width, height: MASCOT_SIZE.height };
  const layout = computeGroupLayout(mascotBounds, DESK);
  const bar = computeBarContentRect({ ...mascotBounds, x: layout.mascot.x, y: layout.mascot.y });
  // The chat's own photo switches ride along (?menu=1, ?hovered=1).
  const extra = ['menu', 'hovered'].filter((k) => params.get(k) === '1').map((k) => `&${k}=1`).join('');
  const chatSrc = `?mode=workbench&child=1&view=buddy-chat${theme ? `&theme=${theme}` : ''}${extra}`;

  return (
    <div style={{
      position: 'relative', width: DESK.width, height: DESK.height, overflow: 'hidden',
      background: 'linear-gradient(150deg, #5b6b8c 0%, #8e7aa8 55%, #c99a8a 100%)',
    }}>
      <iframe
        title="Buddy chat"
        src={chatSrc}
        style={{ position: 'absolute', left: layout.chat.x, top: layout.chat.y, width: CHAT_SIZE.width, height: CHAT_SIZE.height, border: 0, background: 'transparent', colorScheme: 'normal' }}
      />
      {(
        <div className="buddy-bar-root" data-visible="1" style={{
          position: 'absolute', left: bar.x, top: bar.y - 10, width: 'auto', height: bar.height + 20,
        }}>
          <BuddyBarButtons />
        </div>
      )}
      <div style={{ position: 'absolute', left: layout.mascot.x, top: layout.mascot.y, width: MASCOT_SIZE.width, height: MASCOT_SIZE.height }}>
        <MascotRig svgUrl={null} pose="idle" motionRef={motionRef} reducedEffects={false} />
      </div>
    </div>
  );
}
