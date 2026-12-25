import { useEffect } from 'react';
import { createImeRestMemory, type ImeRestMemory } from '../state/ime-rest-memory';
import { aimGlide, stepGlide, newGlide } from '../state/keyboard-glide';
import { createKeyboardLiveLift } from './keyboard-live-lift';

// The on-screen keyboard's height as two variables on <html>. A phone browser reports it
// through visualViewport; the Android app does not resize its WebView (too slow) and sends
// the final height once through window.__ycImeOffset. Desktop: both stay 0.

export function useVisualViewport() {
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    if (!vv) return;

    let frame: number | null = null;
    // The page animates the value itself on its own frame clock, so frame edge, message box and
    // messages move together (per-frame values from the app arrive unevenly).
    //   --kb-offset  — any keyboard: popups, session menu and file editor keep clear of it.
    //   --vvp-offset — only while typing in the chat's message box (.bottom-float); the chat follows.
    const kb = newGlide();
    const chat = newGlide();
    const w = window as unknown as { __ycImeOffset?: (px: number, rest?: boolean) => void; __ycImeNow?: number };
    // Already up when this mounts: the keyboard was opened over the saved copy of the last chat (index.html, the gate).
    let nativeTo = w.__ycImeNow ?? 0;
    let native = false;
    let lastKb = -1;
    let lastChat = -1;
    const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    // Remembered "announced → resting" height: some keyboards (Samsung) announce taller than they
    // settle. A wrong pair is corrected by the resting height and forgotten.
    let restMemory: ImeRestMemory;
    try { restMemory = createImeRestMemory(window.localStorage); } catch { restMemory = createImeRestMemory(null); }
    w.__ycImeOffset = (px: number, rest?: boolean) => {
      nativeTo = rest ? restMemory.rest(px) : restMemory.announce(px);
      native = true;
      w.__ycImeNow = nativeTo;
      schedule();
    };
    // What moves during a glide: keyboard-live-lift.ts.
    const live = createKeyboardLiveLift();

    let lastStep = 0;
    const apply = () => {
      frame = null;
      const now = performance.now();
      // 60 steps a second: 120 Hz frames give an uneven rhythm.
      if ((kb.cur !== kb.to || chat.cur !== chat.to) && now - lastStep < 14) { schedule(); return; }
      lastStep = now;
      // Layout minus visible viewport is the keyboard; max guards orientation changes.
      const reported = Math.max(0, window.innerHeight - vv.height - vv.offsetTop, nativeTo);
      const forChat = !!document.activeElement?.closest?.('.bottom-float');
      // Only the app's keyboard glides; a browser already reports per frame.
      const glide = native && !reduced();
      // Popups take the final height at once.
      aimGlide(kb, reported, false, now);
      aimGlide(chat, forChat ? reported : 0, glide, now);
      stepGlide(kb, now);
      const moving = stepGlide(chat, now);
      const k = Math.round(kb.cur);
      if (k !== lastKb) { lastKb = k; document.documentElement.style.setProperty('--kb-offset', `${k}px`); }
      // Round off sub-pixel jitter.
      const c = Math.round(chat.cur);
      if (moving) { schedule(); live.show(c); return; }
      if (c === lastChat && !live.gliding()) return;
      lastChat = c;
      live.settle(c);
    };

    const schedule = () => {
      if (frame != null) return;
      frame = requestAnimationFrame(apply);
    };

    apply();
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    // Focus can move between chat and elsewhere with the keyboard up.
    document.addEventListener('focusin', schedule);
    document.addEventListener('focusout', schedule);
    return () => {
      if (frame != null) cancelAnimationFrame(frame);
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      document.removeEventListener('focusin', schedule);
      document.removeEventListener('focusout', schedule);
      delete w.__ycImeOffset;
      document.documentElement.style.removeProperty('--vvp-offset');
      document.documentElement.style.removeProperty('--kb-offset');
    };
  }, []);
}
