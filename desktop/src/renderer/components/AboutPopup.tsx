import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useEscClose } from '../hooks/use-esc-close';
import { isUnsupportedHere } from '../utils/ipc-error';
import { useSaveNotice } from '../hooks/useSaveNotice';
import { Toggle } from './settings-toggle';
import { Button, CARD_LEVEL_1, Dialog, FoldRow, SectionLabel, SettingRow, ErrorState } from './ui';
import { formatVersionLine } from '../../shared/version-line';
import { useAgySetUp } from '../hooks/useAgySetUp';
import { getAgyNotice, subscribeAgyNotice } from '../state/agy-notice';
import { agyNoticeWords } from '../../shared/agy-notice';
import { AgyTermsLink } from './AgyTermsLink';
import { phoneOs } from '../android-page';
import { iosSourceUrl } from '../../shared/ios-source';

// About popup for desktop and Android settings.

interface AboutPopupProps {
  open: boolean;
  onClose: () => void;
  platform: 'desktop' | 'android';
  version: string;
  build?: string;
  /** Build channel (e.g. 'BETA') — set only by test builds, never by releases. */
  channel?: string;
}

// The site's legal pages are generated from the canonical Markdown.
const PRIVACY_POLICY_URL = 'https://youcoded.ai/privacy.html';
const TERMS_OF_SERVICE_URL = 'https://youcoded.ai/terms.html';

const DESKTOP_LIBS: { lib: string; license: string; source: string }[] = [
  { lib: 'Electron', license: 'MIT', source: 'github.com/electron/electron' },
  { lib: 'React', license: 'MIT', source: 'github.com/facebook/react' },
  { lib: 'Vite', license: 'MIT', source: 'github.com/vitejs/vite' },
  { lib: 'xterm.js', license: 'MIT', source: 'github.com/xtermjs/xterm.js' },
  { lib: 'node-pty', license: 'MIT', source: 'github.com/microsoft/node-pty' },
  { lib: 'Tailwind CSS', license: 'MIT', source: 'github.com/tailwindlabs/tailwindcss' },
  { lib: 'highlight.js', license: 'BSD 3-Clause', source: 'github.com/highlightjs/highlight.js' },
  { lib: 'partysocket', license: 'MIT / ISC', source: 'github.com/partykit/partykit' },
  { lib: 'Cascadia Code', license: 'SIL OFL', source: 'github.com/microsoft/cascadia-code' },
  // The basic voice (KittenTTS nano) is downloaded on first use with its licence.
  // Its speech data has no entry: see main/voice/tts-pin.ts.
  { lib: 'KittenTTS (YouCoded basic voice, downloaded on first use)', license: 'Apache 2.0', source: 'github.com/KittenML/KittenTTS' },
];

// The iPhone app's own pieces.
const IOS_LIBS: { lib: string; license: string; source: string }[] = [
  { lib: 'Node.js for Mobile Apps (nodejs-mobile)', license: 'MIT', source: 'github.com/nodejs-mobile/nodejs-mobile' },
  { lib: 'Node.js, V8, OpenSSL and their bundled libraries', license: 'MIT / BSD / Apache 2.0', source: 'nodejs.org' },
  { lib: 'React', license: 'MIT', source: 'github.com/facebook/react' },
  { lib: 'Tailwind CSS', license: 'MIT', source: 'github.com/tailwindlabs/tailwindcss' },
  { lib: 'highlight.js', license: 'BSD 3-Clause', source: 'github.com/highlightjs/highlight.js' },
  // A shell and git in JavaScript, since an iPhone cannot start programs.
  { lib: 'just-bash', license: 'Apache 2.0', source: 'github.com/vercel-labs/just-bash' },
  { lib: 'just-git', license: 'MIT', source: 'github.com/blindmansion/just-git' },
  { lib: 'Pyodide (Python)', license: 'MPL-2.0 / PSF', source: 'github.com/pyodide/pyodide' },
  // GPL parts must be named with where their source is. Versions:
  // ios/runtime/package-lock.json, ios/runtime/pins.env.
  { lib: 'unkernel, with the Linux kernel', license: 'MIT / GPL-2.0', source: 'github.com/pithings/unkernel' },
  { lib: 'Alpine Linux (BusyBox, musl and other packages)', license: 'GPL-2.0 / MIT / others', source: 'alpinelinux.org' },
];

const ANDROID_LIBS: { lib: string; license: string; source: string }[] = [
  // Termux licenses terminal-emulator as Apache 2.0 (the rest is GPLv3).
  { lib: 'Termux terminal-emulator', license: 'Apache 2.0', source: 'github.com/termux/termux-app' },
  { lib: 'AndroidX / Jetpack Compose', license: 'Apache 2.0', source: 'developer.android.com' },
  { lib: 'Apache Commons Compress', license: 'Apache 2.0', source: 'commons.apache.org' },
  { lib: 'CommonMark', license: 'BSD 2-Clause', source: 'github.com/commonmark/commonmark-java' },
  { lib: 'XZ for Java', license: 'Public Domain', source: 'tukaani.org/xz' },
  { lib: 'Zstd-JNI', license: 'BSD', source: 'github.com/luben/zstd-jni' },
  { lib: 'Cascadia Mono', license: 'SIL OFL', source: 'github.com/microsoft/cascadia-code' },
];

// Opt-out toggle for anonymous analytics; default on, no confirmation.
function AnalyticsOptInToggle() {
  const [optIn, setOptIn] = useState<boolean | null>(null);
  const { run, notice } = useSaveNotice(true); // always mounted while the popup is open; unmounts with it
  // Last saved value and what the switch shows. Declared before the early return (hook order).
  const saved = useRef<boolean | null>(null);
  const current = useRef<boolean | null>(null);
  if (saved.current === null && optIn !== null) { saved.current = optIn; current.current = optIn; }

  // Set only by a real failure of the newest read; cleared by a successful one.
  const [readFailed, setReadFailed] = useState(false);
  const [readTry, setReadTry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setReadFailed(false);
    Promise.resolve(window.claude.analytics.getOptIn()).then(
      (v) => { if (!cancelled) setOptIn(v); },
      (e: unknown) => { if (!cancelled && !isUnsupportedHere(e)) { console.warn('[about] usage-stats setting read failed:', e); setReadFailed(true); } }, // not allowed over remote: row stays hidden, as before
    );
    return () => { cancelled = true; };
  }, [readTry]);

  if (optIn === null && readFailed) {
    return <ErrorState variant="inline" message="Couldn't load the usage stats setting." onRetry={() => setReadTry((n) => n + 1)} />;
  }
  // No render until known, or it flickers OFF → ON.
  if (optIn === null) return null;

  // A failed save returns to the last SAVED value, not "the opposite of the click"
  // (wrong when two quick clicks both fail). Try again re-sends.
  const apply = (next: boolean) => {
    current.current = next;
    setOptIn(next);  // optimistic
    void run(
      'optin', 'the usage stats setting',
      async () => { await window.claude.analytics.setOptIn(next); saved.current = next; },
      () => { current.current = saved.current; setOptIn(saved.current); },
      () => apply(current.current === saved.current && next !== saved.current ? next : (current.current as boolean)),
    );
  };
  const flip = () => apply(!(current.current ?? optIn));

  return (
    <>
      <SettingRow
        variant="item"
        title="Share anonymous usage stats"
        description="Sends a daily ping with the fields listed above."
        control={<Toggle enabled={optIn} onToggle={flip} label="Share anonymous usage stats" />}
      />
      {notice('optin', 'mt-2')}
    </>
  );
}

/** The Antigravity first-use notice, to read again; only where it is set up. */
function AgyNoticeFold() {
  const setUp = useAgySetUp({ fresh: false });
  const plugin = useSyncExternalStore(subscribeAgyNotice, getAgyNotice).plugin;
  if (!setUp) return null;
  return (
    <FoldRow title="Antigravity chats">
      <div className="space-y-1.5">
        {agyNoticeWords(plugin).map((words) => <p key={words} className="text-2xs text-fg-dim leading-relaxed">{words}</p>)}
        <p className="text-2xs text-fg-dim leading-relaxed"><AgyTermsLink /></p>
      </div>
    </FoldRow>
  );
}

export default function AboutPopup({ open, onClose, platform, version, build, channel }: AboutPopupProps) {

  useEscClose(open, onClose);

  if (!open) return null;

  // The iPhone's programs, downloads and usage messages are not Android's.
  const ios = phoneOs() === 'ios';
  const libs = platform === 'desktop' ? DESKTOP_LIBS : ios ? IOS_LIBS : ANDROID_LIBS;
  const versionLine = formatVersionLine({ version, build, channel });

  return createPortal(
    <>
      <Dialog screen="settings/about" open onClose={onClose} title="About" size="panel">
          {/* Cards and fold-outs. The privacy copy needs re-approval to edit. */}
          <section>
            <SectionLabel className="mb-2">Disclaimer</SectionLabel>
            <div className={`${CARD_LEVEL_1} px-3 py-2.5 space-y-1.5`}>
              <p className="text-2xs text-fg-dim leading-relaxed">YouCoded is an independent, community-built project. It is not affiliated with, endorsed by, or officially supported by Anthropic.</p>
              <p className="text-2xs text-fg-dim leading-relaxed">"Claude" and "Claude Code" are trademarks of Anthropic, PBC.</p>
              <p className="text-2xs text-fg-dim leading-relaxed">Thanks to the Anthropic team for building Claude Code. This project exists because of their work.</p>
            </div>
          </section>

          <section>
            <SectionLabel className="mb-2">Privacy</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
              <p className="text-2xs text-fg-dim leading-relaxed">Your Claude Pro/Max sign-in is stored locally on your device. It is never transmitted to or collected by YouCoded. All Claude Code interactions happen directly between the on-device CLI and Anthropic's servers. YouCoded does not collect any personal data or message content.</p>
              <FoldRow title="Your account (optional)">
                <p className="text-2xs text-fg-dim leading-relaxed">Signing in with GitHub creates a YouCoded account. We store: your GitHub username, display name, avatar, and handle; your theme likes, plugin reviews, and install records. We never see your GitHub password or private repos — sign-in uses read-only access to your public profile. Delete your account any time in Settings → Account; deletion removes everything above immediately. Analytics stays separate: your account is never linked to the anonymous device statistics described below.</p>
              </FoldRow>
              <FoldRow title="Friends & presence (optional)">
                <p className="text-2xs text-fg-dim leading-relaxed">If you use friends, we store your friend list, pending requests, and your block list (your block list is visible only to you). While you're signed in with the app open, your friends — and only your friends — can see that you're online and, after you disconnect, a single "last seen" time. We never keep a history of when you were online. You can appear offline any time (incognito in the games panel), download everything we store (Settings → Account → Download my data), and deleting your account removes all of it immediately.</p>
              </FoldRow>
              <FoldRow title="Anonymous usage stats">
                <div className="space-y-1.5">
                  <p className="text-2xs text-fg-dim leading-relaxed">By default, your device may send anonymous usage data to YouCoded once per day, including:</p>
                  {platform === 'desktop' ? (
                    <ul className="text-2xs text-fg-dim leading-relaxed list-disc pl-5 space-y-0.5">
                  <li>An irreversible hash of your device's hardware ID (the raw ID never leaves your device — it's hashed locally before transmission)</li>
                  <li>Installed app version (e.g. <code>1.3.0</code>)</li>
                  <li>Platform and OS (e.g. <code>desktop / mac</code>)</li>
                  <li>Country and approximate region (e.g. US state), derived from your IP address by Cloudflare. IP addresses are never stored.</li>
                </ul>
                  ) : (
                    <ul className="text-2xs text-fg-dim leading-relaxed list-disc pl-5 space-y-0.5">
                  <li>An irreversible hash of your device's hardware ID (the raw ID never leaves your device — it's hashed locally before transmission)</li>
                  <li>Installed app version (e.g. <code>1.3.0</code>)</li>
                  <li>Platform (<code>android</code>){ios ? ' — the iPhone app does not send these messages yet' : ''}</li>
                  <li>Country and approximate region (e.g. US state), derived from your IP address by Cloudflare. IP addresses are never stored.</li>
                </ul>
                  )}
                  {/* The other one-time messages analytics-service.ts can send. */}
                  <p className="text-2xs text-fg-dim leading-relaxed">Two more kinds of message are sent at most once each: while you first set up the app, how far setup got (reaching sign-in, which way you chose to sign in, setup finishing, your first chat opening, your first message) and a one-word name for a step that failed or that you cancelled; and if you turn this off, one last notice saying so, without the device hash.</p>
                  <p className="text-2xs text-fg-dim leading-relaxed">No message content, no usernames, no tokens, no file paths. The collection of this information helps improve YouCoded for yourself and future users. You may disable this below at any time.</p>
                </div>
              </FoldRow>
              <AnalyticsOptInToggle />
              <AgyNoticeFold />
              {platform === 'desktop' ? (
                <FoldRow title="Remote access and games">
                  <div className="space-y-1.5">
                    <p className="text-2xs text-fg-dim leading-relaxed">Remote access (when enabled) serves the UI over your local network or Tailscale. Remote connections are NOT TLS-encrypted — use Tailscale for sensitive conversations since it provides WireGuard encryption end-to-end.</p>
                    <p className="text-2xs text-fg-dim leading-relaxed">Multiplayer game moves are relayed through the YouCoded server (hosted by Cloudflare) only while a game is open; challenges and the friends lobby go through the YouCoded server. No game traffic is retained server-side beyond the active room.</p>
                  </div>
                </FoldRow>
              ) : ios ? null : (
                <FoldRow title="Setup downloads">
                  <p className="text-2xs text-fg-dim leading-relaxed">During initial setup, Termux runtime packages are downloaded from packages.termux.dev over HTTPS with SHA256 verification.</p>
                </FoldRow>
              )}
            </div>
          </section>

          <section>
            <SectionLabel className="mb-2">Licenses</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
              {platform === 'desktop' ? (
                <>
                  <p className="text-2xs text-fg-dim leading-relaxed">The YouCoded desktop application is licensed under the MIT License.</p>
                  <p className="text-2xs text-fg-dim leading-relaxed">The YouCoded Android application is MIT-licensed as well; it includes Termux&apos;s terminal-emulator library under the Apache License 2.0.</p>
                </>
              ) : ios ? (
                <>
                  <p className="text-2xs text-fg-dim leading-relaxed">The YouCoded iPhone application is licensed under the MIT License, the same as the desktop app and the shared interface that powers both.</p>
                  <p className="text-2xs text-fg-dim leading-relaxed">It includes Node.js for Mobile Apps, which is licensed under the MIT License.</p>
                </>
              ) : (
                <>
                  <p className="text-2xs text-fg-dim leading-relaxed">The YouCoded Android application is licensed under the MIT License, the same as the desktop app and the shared interface that powers both.</p>
                  <p className="text-2xs text-fg-dim leading-relaxed">It includes a copy of Termux&apos;s terminal-emulator library, which is licensed under the Apache License 2.0; its license and NOTICE ship with the app.</p>
                </>
              )}
              <FoldRow title="Open-source libraries">
                <div className="space-y-1 px-1">
                  {libs.map(({ lib, license, source }) => (
                    <div key={lib}>
                      <span className="text-3xs text-fg-2 font-medium">{lib}</span>
                      <span className="text-3xs text-fg-muted ml-1">· {license} · {source}</span>
                    </div>
                  ))}
                </div>
              </FoldRow>
              {/* The iPhone app's GPL parts need their exact source offered to every recipient. */}
              {ios && (
                <Button variant="secondary" size="sm" className="w-full" onClick={() => void window.claude.shell.openExternal(iosSourceUrl(version, build))}>Source code for the Linux parts</Button>
              )}
            </div>
          </section>
          {/* At the bottom, buttons full width. */}
          <section>
            <SectionLabel className="mb-2">Version and policies</SectionLabel>
            <div className={`${CARD_LEVEL_1} p-3 space-y-2`}>
              <p className="text-xs text-fg-2">{versionLine}</p>
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" className="flex-1" onClick={() => void window.claude.shell.openExternal(PRIVACY_POLICY_URL)}>Privacy policy</Button>
                <Button variant="secondary" size="sm" className="flex-1" onClick={() => void window.claude.shell.openExternal(TERMS_OF_SERVICE_URL)}>Terms of service</Button>
              </div>
            </div>
          </section>
      </Dialog>
    </>,
    document.body,
  );
}
