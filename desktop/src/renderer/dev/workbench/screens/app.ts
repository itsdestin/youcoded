// App-wide dialogs that belong to no one area.
import type { ScreenEntry } from './types';
import { NOTICE_CATALOGUE } from '../notice-catalogue';

const app = (name: string, ...tags: string[]): ScreenEntry => ({ name, tags: ['app', ...tags] });

export const APP: readonly ScreenEntry[] = [
  app('app/unsaved-before-quit', 'dialog'),
  // A short window: the list scrolls and the buttons stay put.
  { ...app('app/unsaved-before-quit#short', 'dialog'), viewport: { width: 1440, height: 480 } },
  // Refused after teardown of a restart: it quits instead.
  app('app/unsaved-before-quit/after-restart', 'dialog'),
  app('app/unsaved-before-quit/discard', 'dialog'),
  // No "all saved" state: once nothing is unsaved the quit goes on.
  // The icon sheet (IconSheet.tsx), photo-only build.
  { name: 'dev/icons', tags: ['dev'], viewport: { width: 1440, height: 1300 } },
  // The status-tag sheet (PillSheet.tsx).
  { name: 'dev/pills', tags: ['dev'] },
  // The real Open tasks popup over practice tasks (OpenTasksPractice.tsx).
  { name: 'dev/open-tasks', tags: ['dev'], mark: 'chat/open-tasks' },
  // The same over a native session's TodoWrite list.
  { name: 'dev/open-tasks#native', tags: ['dev'], mark: 'chat/open-tasks', params: { tasks: 'native' } },
  // The phone's start-up screens and notices (GatePractice.tsx, ToastPractice.tsx).
  ...(['connecting', 'unreachable', 'tab', 'login'] as const).map((g) => ({
    name: `dev/gate#${g}`, tags: ['dev', 'narrow'], viewport: { width: 390, height: 844 }, params: { gate: g }, newIn: 'after' as const,
  })),
  ...(['lost', 'password'] as const).map((t) => ({
    name: `dev/toast#${t}`, tags: ['dev', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: t }, newIn: 'after' as const,
  })),
  { name: 'dev/toast#turned-off', tags: ['dev'], session: 'wb-1', params: { toast: 'turned-off' }, newIn: 'after' as const, sameAs: { name: 'dev/toast#n-plugin-turned-off', why: 'The same notice raised by its catalogue name for the review deck.' } },
  // "Signed out of your YouCoded account" notice.
  ...['held', 'cant', 'failed'].map((w) => ({ name: `dev/toast#strip-${w}`, tags: ['dev', 'notice'], session: 'wb-1', params: { toast: 'none', strip: w }, newIn: 'after' as const })),
  ...['plugin-turned-off', 'settings-repaired', 'saved-password-expired'].map((id) => ({ name: `dev/toast#k7-${id}`, tags: ['dev', 'notice'], session: 'wb-1', params: { toast: `k7:${id}` }, newIn: 'after' as const,
    sameAs: { name: `dev/toast#n-${id}`, why: 'The same needs-you notice raised by its catalogue name.' } })),
  { name: 'dev/toast#two-needs-you-and-quick', tags: ['dev', 'notice'], session: 'wb-1', params: { toast: 'stack' }, newIn: 'after' as const },
  { name: 'dev/toast#two-needs-you-and-quick-phone', tags: ['dev', 'notice', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'stack' }, newIn: 'after' as const },
  ...['held', 'failed'].map((w) => ({ name: `dev/toast#strip-${w}-phone`, tags: ['dev', 'notice', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'none', strip: w }, newIn: 'after' as const })),
  { name: 'dev/toast#n-compact-busy-phone', tags: ['dev', 'notice', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'n:compact-busy' }, newIn: 'after' as const },
  { name: 'dev/toast#none', tags: ['dev'], session: 'wb-1', params: { toast: 'none' }, newIn: 'after' as const, sameAs: { name: 'chat#queue-idle-after', why: 'The same chat with no notice raised (the Before picture for the signed-out notice).' } },
  { name: 'dev/toast#action-failed', tags: ['dev'], session: 'wb-1', params: { toast: 'action-failed' }, newIn: 'after' as const, sameAs: { name: 'dev/toast#n-copy-path', why: 'The same notice raised by its catalogue name for the review deck.' } },
  { name: 'dev/toast#signed-out', tags: ['dev'], session: 'wb-1', params: { toast: 'signed-out' }, newIn: 'after' as const, sameAs: { name: 'dev/toast#n-session-lost', why: 'The same notice raised by its catalogue name for the review deck.' } },
  { name: 'dev/toast#settings-repaired', tags: ['dev'], session: 'wb-1', params: { toast: 'settings-repaired' }, newIn: 'after' as const, sameAs: { name: 'dev/toast#n-settings-repaired', why: 'The same notice raised by its catalogue name for the review deck.' } },
  // Over the terminal view, whose message bar is inert and zero-size: the notice must stay on screen.
  { name: 'dev/toast#settings-repaired-terminal', tags: ['dev'], session: 'wb-1', params: { toast: 'settings-repaired' }, open: ['Terminal'], newIn: 'after' as const },
  // Every floating notice (notice-catalogue.ts). Repeats use sameAs: they share one sentence on purpose.
  ...NOTICE_CATALOGUE.map((n, i) => {
    const first = NOTICE_CATALOGUE.slice(0, i).find((o) => o.text === n.text && JSON.stringify(o.strip ?? null) === JSON.stringify(n.strip ?? null) && !!o.untilClosed === !!n.untilClosed);
    return { name: `dev/toast#n-${n.id}`, tags: ['dev', 'notice'], session: 'wb-1', params: { toast: `n:${n.id}` }, newIn: 'after' as const,
      ...(first ? { sameAs: { name: `dev/toast#n-${first.id}`, why: 'Merged notices: the same sentence is shared on purpose.' } } : {}) };
  }),
  { name: 'dev/toast#turned-off-phone', tags: ['dev', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'turned-off' }, newIn: 'after' as const },
];
