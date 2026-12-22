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

// Shared About popup for Desktop and Android settings. Previously this was an
// inline collapsible inside SettingsPanel on both platforms, which didn't match
// the rest of the settings menu popups (PreferencesPopup, ModelPicker, etc.).
// Now it's a proper layer-2 overlay: centered, theme-driven glass surface,
// scrim-to-dismiss, Escape-to-close.

interface AboutPopupProps {
  open: boolean;
  onClose: () => void;
  platform: 'desktop' | 'android';
  version: string;
  build?: string;
  /** Build channel (e.g. 'BETA') — set only by test builds, never by releases. */
  channel?: string;
}

// WHY: the website provides the approved reading experience on both platforms;
// its pages are generated from the canonical Markdown, not separate legal copy.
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
  // WHY listed here: the YouCoded basic voice is the KittenTTS nano models (Apache-2.0; other languages use KittenTTS 2 nano, same maker and licence). It is not part of the app: it is downloaded on first use into its own folder, with its licence text beside it.
  // (The speech data the model reads has no entry of its own; see the notes in main/voice/tts-pin.ts. Kokoro, an earlier bigger voice, was dropped 2026-12-21.)
  { lib: 'KittenTTS (YouCoded basic voice, downloaded on first use)', license: 'Apache 2.0', source: 'github.com/KittenML/KittenTTS' },
];

// The iPhone app's own pieces (2026-11-25): the page and backend are the desktop's; the shell adds Node for iOS, and the built-in command line below.
const IOS_LIBS: { lib: string; license: string; source: string }[] = [
  { lib: 'Node.js for Mobile Apps (nodejs-mobile)', license: 'MIT', source: 'github.com/nodejs-mobile/nodejs-mobile' },
  { lib: 'Node.js, V8, OpenSSL and their bundled libraries', license: 'MIT / BSD / Apache 2.0', source: 'nodejs.org' },
  { lib: 'React', license: 'MIT', source: 'github.com/facebook/react' },
  { lib: 'Tailwind CSS', license: 'MIT', source: 'github.com/tailwindlabs/tailwindcss' },
  { lib: 'highlight.js', license: 'BSD 3-Clause', source: 'github.com/highlightjs/highlight.js' },
  // The built-in command line (2026-11-26): a shell and a git, both written in JavaScript, so the assistant can run commands
  // where an iPhone cannot start programs. Their licence texts ship inside the app (legal/ in the backend bundle).
  { lib: 'just-bash', license: 'Apache 2.0', source: 'github.com/vercel-labs/just-bash' },
  { lib: 'just-git', license: 'MIT', source: 'github.com/blindmansion/just-git' },
  { lib: 'Pyodide (Python)', license: 'MPL-2.0 / PSF', source: 'github.com/pyodide/pyodide' },
  // The small Linux computer Claude Code runs in on iPhone ("the box", card #89). WHY listed (Destin, 2026-12-12 deck
  // iphone-app-store Q-2 "comply-ship"): the Linux kernel inside unkernel and much of Alpine are GPL-2.0, which
  // requires naming them and saying where their source is. Versions: ios/runtime/package-lock.json, ios/runtime/pins.env.
  { lib: 'unkernel, with the Linux kernel', license: 'MIT / GPL-2.0', source: 'github.com/pithings/unkernel' },
  { lib: 'Alpine Linux (BusyBox, musl and other packages)', license: 'GPL-2.0 / MIT / others', source: 'alpinelinux.org' },
];

const ANDROID_LIBS: { lib: string; license: string; source: string }[] = [
  // Termux's LICENSE.md carves terminal-emulator out as Apache 2.0 (the rest of
  // termux-app is GPLv3). terminal-view is no longer linked — see app/build.gradle.kts.
  { lib: 'Termux terminal-emulator', license: 'Apache 2.0', source: 'github.com/termux/termux-app' },
  { lib: 'AndroidX / Jetpack Compose', license: 'Apache 2.0', source: 'developer.android.com' },
  { lib: 'Apache Commons Compress', license: 'Apache 2.0', source: 'commons.apache.org' },
  { lib: 'CommonMark', license: 'BSD 2-Clause', source: 'github.com/commonmark/commonmark-java' },
  { lib: 'XZ for Java', license: 'Public Domain', source: 'tukaani.org/xz' },
  { lib: 'Zstd-JNI', license: 'BSD', source: 'github.com/luben/zstd-jni' },
  { lib: 'Cascadia Mono', license: 'SIL OFL', source: 'github.com/microsoft/cascadia-code' },
];

// Opt-out toggle for anonymous analytics.
// Matches the shape of the skip-permissions toggle in SettingsPanel — label row
// + description row + <Toggle>. Default ON; single click flips. No confirmation
// dialog (parallel with skip-permissions and reduced-effects). No destructive red.
function AnalyticsOptInToggle() {
  const [optIn, setOptIn] = useState<boolean | null>(null);
  const { run, notice } = useSaveNotice(true); // always mounted while the popup is open; unmounts with it
  // Last value known to be saved, and what the switch shows now (see apply below). Declared before the early return: hooks keep their order.
  const saved = useRef<boolean | null>(null);
  const current = useRef<boolean | null>(null);
  if (saved.current === null && optIn !== null) { saved.current = optIn; current.current = optIn; }

  // Card #134 round 4: a read that failed left this row missing with no word. `readFailed` is set only by a real failure of the
  // newest read (unmount cancels it) and cleared by a successful read, i.e. Try again.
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
  // Don't render until we know the state — avoids a visible flicker from OFF → ON.
  if (optIn === null) return null;

  // N1 (Destin): a failed save is said inside this popup, under the row, and the switch goes back to the last value KNOWN to be saved
  // (not to "the opposite of what was just clicked", which is wrong when two quick clicks both fail). `current` is what the switch
  // shows now; Try again re-sends it.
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

/**
 * The Antigravity first-use notice, to read again (Destin, after-walkthrough Q-notice-where: "in the about tab somewhere"). The same words
 * and link as the notice itself, the Settings card's (i) and the chat's Context popup; only where Antigravity is set up on this computer.
 */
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

  // Escape-to-close, matching PreferencesPopup/ModelPickerPopup convention.
  useEscClose(open, onClose);

  if (!open) return null;

  // WHY `ios`: the iPhone app shows the phone layout of this screen, but its bundled programs, downloads and usage
  // messages are not Android's, and saying they are would be untrue.
  const ios = phoneOs() === 'ios';
  const libs = platform === 'desktop' ? DESKTOP_LIBS : ios ? IOS_LIBS : ANDROID_LIBS;
  const versionLine = formatVersionLine({ version, build, channel });

  return createPortal(
    <>
      <Dialog screen="settings/about" open onClose={onClose} title="About" size="panel">
          {/* WHY cards + fold-outs (popup-spacing SP-2, Destin: "each of the text
              sections below a header could go in a card… make some sections
              collapsible so this is easier to navigate and more concise"). Every
              sentence is the approved copy, unchanged (privacy copy needs
              re-approval to edit); only its arrangement moved. The policy links are
              outlined buttons, since underlined text is only for links inside a
              sentence (guide, Buttons). */}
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
                  {/* WHY (analytics deck U-2/U-6, 2026-10-31): the two one-time messages analytics-service.ts can send besides the daily one. */}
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
              {/* WHY (legal review 2026-12-21, item 1): the GPL parts of the iPhone app (Linux kernel, BusyBox) need their exact
                  source offered to every recipient. One outlined button, the same kind as the policy links below, goes to
                  this build's source release. */}
              {ios && (
                <Button variant="secondary" size="sm" className="w-full" onClick={() => void window.claude.shell.openExternal(iosSourceUrl(version, build))}>Source code for the Linux parts</Button>
              )}
            </div>
          </section>
          {/* WHY at the bottom, buttons full width (nothing-bare#NB-2, Destin: text
              and buttons inline when they fit, and when stacked "centered/full width
              instead of right aligned"; "put it at the bottom of the page"). The
              version still leads this card; the popup now opens on Disclaimer. */}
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
