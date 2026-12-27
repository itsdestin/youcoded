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
  ...(['connecting', 'tailscale-off', 'unreachable', 'tab', 'login'] as const).map((g) => ({
    name: `dev/gate#${g}`, tags: ['dev', 'narrow'], viewport: { width: 390, height: 844 }, params: { gate: g },
  })),
  // The browser page's password screen after the computer said no (GatePractice.tsx): too many wrong passwords, a refusal for another
  // reason, a sign-in timed out after 90 days unused (new words), and the Android app refusing a computer that is not on Tailscale
  // (a notice over the phone's own app, so it waits for the notice to appear).
  ...(['login-too-many', 'login-refused'] as const).map((g) => ({
    name: `dev/gate#${g}`, tags: ['dev', 'narrow', 'error-state'], viewport: { width: 390, height: 844 }, params: { gate: g },
    open: [{ do: 'type', target: { role: 'textbox', label: 'Password' }, text: 'practice-password' }, 'Connect'],
    ...(g === 'login-too-many' ? { newIn: 'after' as const } : {}),
  })),
  { name: 'dev/gate#login-expired', tags: ['dev', 'narrow'], viewport: { width: 390, height: 844 }, params: { gate: 'login-expired' }, newIn: 'after' as const },
  { name: 'dev/gate#tailscale', tags: ['dev', 'narrow', 'error-state'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { gate: 'tailscale' }, waitMs: 3000, newIn: 'after' as const },
  { name: 'dev/gate#slow', tags: ['dev', 'narrow'], viewport: { width: 390, height: 844 }, params: { gate: 'connecting' }, waitMs: 4500 },
  ...(['lost', 'password'] as const).map((t) => ({
    name: `dev/toast#${t}`, tags: ['dev', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: t },
  })),
  // The workbench tool-card gallery, one section per picture (dev/workbench/ToolsPractice.tsx): every tool
  // card from its recorded fixtures — common calls, agents, failures and approvals, admin password,
  // chatsearch, delivered files, skills, grouped cards. Tall window so a section needs no scrolling.
  ...['Individual tool cards', 'Agents & specialists', 'Failures & status variants', 'Admin password', 'Chatsearch cards', 'Deliverable cards', 'Skill cards', 'Grouped tool cards'].map((t, i) => ({
    name: i === 0 ? 'dev/tools' : `dev/tools#${t.toLowerCase().replace(/[^a-z]+/g, '-').replace(/-$/, '')}`,
    tags: ['dev'], viewport: { width: 1440, height: i === 0 ? 1500 : 1100 }, params: { section: String(i) },
  })),
  // Choosing the computer's files over remote access (HostFilePicker.tsx).
  { name: 'files/host-picker', tags: ['narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1' },
  { name: 'files/host-picker/browse', tags: ['narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1' },
  { name: 'files/host-picker/browse#pictures', tags: ['narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', open: ['Pictures 86 items', 'works_town_mid.png 1.8 MB · 4m ago'] },
  { name: 'files/host-picker/browse#wide', tags: [], session: 'wb-1', open: ['Pictures 86 items', 'works_town_mid.png 1.8 MB · 4m ago'] },
  { name: 'files/host-picker/folder', tags: ['narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', open: ['Documents 48 items'] },
  { name: 'dev/toast#turned-off', tags: ['dev'], session: 'wb-1', params: { toast: 'turned-off' }, sameAs: { name: 'dev/toast#n-plugin-turned-off', why: 'The same notice raised by its catalogue name for the review deck.' } },
  // "Signed out of your YouCoded account" notice.
  ...['held', 'cant', 'failed'].map((w) => ({ name: `dev/toast#strip-${w}`, tags: ['dev', 'notice'], session: 'wb-1', params: { toast: 'none', strip: w } })),
  ...['plugin-turned-off', 'settings-repaired', 'saved-password-expired'].map((id) => ({ name: `dev/toast#k7-${id}`, tags: ['dev', 'notice'], session: 'wb-1', params: { toast: `k7:${id}` },
    sameAs: { name: `dev/toast#n-${id}`, why: 'The same needs-you notice raised by its catalogue name.' } })),
  { name: 'dev/toast#two-needs-you-and-quick', tags: ['dev', 'notice'], session: 'wb-1', params: { toast: 'stack' } },
  { name: 'dev/toast#two-needs-you-and-quick-phone', tags: ['dev', 'notice', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'stack' } },
  ...['held', 'failed'].map((w) => ({ name: `dev/toast#strip-${w}-phone`, tags: ['dev', 'notice', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'none', strip: w } })),
  { name: 'dev/toast#n-compact-busy-phone', tags: ['dev', 'notice', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'n:compact-busy' } },
  { name: 'dev/toast#none', tags: ['dev'], session: 'wb-1', params: { toast: 'none' }, sameAs: { name: 'chat#queue-idle-after', why: 'The same chat with no notice raised (the Before picture for the signed-out notice).' } },
  { name: 'dev/toast#action-failed', tags: ['dev'], session: 'wb-1', params: { toast: 'action-failed' }, sameAs: { name: 'dev/toast#n-copy-path', why: 'The same notice raised by its catalogue name for the review deck.' } },
  { name: 'dev/toast#signed-out', tags: ['dev'], session: 'wb-1', params: { toast: 'signed-out' }, sameAs: { name: 'dev/toast#n-session-lost', why: 'The same notice raised by its catalogue name for the review deck.' } },
  { name: 'dev/toast#settings-repaired', tags: ['dev'], session: 'wb-1', params: { toast: 'settings-repaired' }, sameAs: { name: 'dev/toast#n-settings-repaired', why: 'The same notice raised by its catalogue name for the review deck.' } },
  // Over the terminal view, whose message bar is inert and zero-size: the notice must stay on screen.
  { name: 'dev/toast#settings-repaired-terminal', tags: ['dev'], session: 'wb-1', params: { toast: 'settings-repaired' }, open: ['Terminal'] },
  // Every floating notice (notice-catalogue.ts). Repeats use sameAs: they share one sentence on purpose.
  ...NOTICE_CATALOGUE.map((n, i) => {
    const first = NOTICE_CATALOGUE.slice(0, i).find((o) => o.text === n.text && JSON.stringify(o.strip ?? null) === JSON.stringify(n.strip ?? null) && !!o.untilClosed === !!n.untilClosed);
    return { name: `dev/toast#n-${n.id}`, tags: ['dev', 'notice'], session: 'wb-1', params: { toast: `n:${n.id}` },
      ...(first ? { sameAs: { name: `dev/toast#n-${first.id}`, why: 'Merged notices: the same sentence is shared on purpose.' } } : {}) };
  }),
  // Mesh: another of the person's devices added or removed a device; the app's floating notice says so (raised by the real path: the engine's answer, then the notice).
  ...['added', 'removed', 'together', 'removed-here', 'clock'].flatMap((w) => [
    { name: `dev/toast#device-${w}`, tags: ['dev', 'notice', 'mesh'], session: 'wb-1', params: { toast: 'none', mesh: `notice-${w}` }, waitMs: 500 },
    { name: `dev/toast#device-${w}-phone`, tags: ['dev', 'notice', 'narrow', 'mesh'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'none', mesh: `notice-${w}` }, waitMs: 500 },
  ]),
  // the once-only reminder to update the other devices of the old sync
  { name: 'dev/toast#device-update', tags: ['dev', 'notice', 'mesh'], session: 'wb-1', params: { toast: 'none', mesh: 'list', updateOthers: '1' }, waitMs: 800 },
  { name: 'dev/toast#device-update-phone', tags: ['dev', 'notice', 'narrow', 'mesh'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'none', mesh: 'list', updateOthers: '1' }, waitMs: 800 },
  { name: 'dev/toast#turned-off-phone', tags: ['dev', 'narrow'], viewport: { width: 390, height: 844 }, session: 'wb-1', params: { toast: 'turned-off' } },
];
