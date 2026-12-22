// The buddy's chat window with a conversation, rendering the shipping <BuddyChatApp/>. Photograph it at
// CHAT_SIZE (320x480). ?mode=workbench&child=1&view=buddy-chat[&theme=<slug>].

import React, { useEffect } from 'react';
import { BuddyChatApp } from '../../../components/buddy/BuddyChatApp';
import { useChatDispatch } from '../../../state/chat-context';

// Module scope, before ThemeProvider (see BuddySessionScreens.tsx).
try {
  const t = new URLSearchParams(window.location.search).get('theme');
  if (t) {
    localStorage.setItem('youcoded-theme', t);
    document.documentElement.setAttribute('data-theme', t);
  }
} catch { /* private mode */ }

document.documentElement.setAttribute('data-mode', 'buddy-chat');

function Seed() {
  const dispatch = useChatDispatch();
  useEffect(() => {
    const off = (window.claude.on as any).seedChat?.((payload: any) => dispatch({ type: 'CHAT_STATE_SEEDED', sessions: payload } as any));
    return typeof off === 'function' ? off : undefined;
  }, [dispatch]);
  return null;
}

export function BuddyChatScreen() {
  return <BuddyChatApp seed={<Seed />} />;
}
