// The buddy floater's empty screen (New Session / Resume Session panes), rendering the shipping
// <BuddyWelcome/> at CHAT_SIZE 320x480: the model picker panel has a 320px minimum, so a wider frame hides
// its clipping. ?mode=workbench&child=1&view=buddy-session

import React from 'react';
import { BuddyWelcome } from '../../../components/buddy/BuddyWelcome';
import { CHAT_SIZE } from '../../../../shared/buddy-geometry';

// ?theme=<slug> is handled here, not in index.tsx, whose override runs outside the dev-only branch. At
// module scope so it lands before ThemeProvider reads the key, or one frame paints the old theme.
try {
  const t = new URLSearchParams(window.location.search).get('theme');
  if (t) {
    localStorage.setItem('youcoded-theme', t);
    document.documentElement.setAttribute('data-theme', t);
  }
} catch { /* private mode */ }

export function BuddySessionScreensMockup() {
  const [created, setCreated] = React.useState<string | null>(null);
  // ?bare=1 makes the panel the viewport. The framed version has a wider `innerWidth`, so viewport clamps
  // (the model picker) do not reproduce; screenshot at 320x480 with ?bare=1.
  const bare = new URLSearchParams(window.location.search).get('bare') === '1';

  const panel = (
    <div
      className="buddy-chat-panel"
      style={{
        width: bare ? '100vw' : CHAT_SIZE.width,
        height: bare ? '100vh' : CHAT_SIZE.height,
        // Matches BuddyChat's shell padding.
        padding: '12px 10px',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
        <BuddyWelcome onSessionCreated={setCreated} />
      </div>
    </div>
  );

  if (bare) return panel;

  return (
    <div className="min-h-screen bg-canvas text-fg p-8">
      <h1 className="text-sm font-semibold mb-1">Buddy floater — session screens</h1>
      <p className="text-2xs text-fg-dim mb-6 max-w-xl leading-relaxed">
        The floater&rsquo;s chat window at its real {CHAT_SIZE.width}&times;{CHAT_SIZE.height}.
        Both buttons open a pane: New Session is the form, Resume Session is the recent
        list. Everything below is live against the fake backend — pick a model, expand a
        conversation, press Create or Resume.
      </p>

      {panel}

      <p className="text-2xs text-fg-dim mt-4 max-w-xl leading-relaxed">
        Add <code className="text-fg">&amp;bare=1</code> and size the window to
        320&times;480 to reproduce the floater&rsquo;s real viewport — the only way to see
        how a popover that clamps to the viewport actually lands there.
      </p>

      {created && (
        <p className="text-2xs text-fg-dim mt-4">
          Started session <code className="text-fg">{created}</code>. In the real floater the
          screen would now be the conversation.
        </p>
      )}
    </div>
  );
}
