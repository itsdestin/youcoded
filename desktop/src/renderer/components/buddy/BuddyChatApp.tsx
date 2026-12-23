import { useEffect, useState } from 'react';
import { ThemeProvider } from '../../state/theme-context';
import { ChatProvider } from '../../state/chat-context';
import { BuddyChat } from './BuddyChat';
import { AgyNoticeDialog } from '../AgyNoticeDialog';
import { EscCloseProvider } from '../../hooks/use-esc-close';

type Phase = 'enter' | 'exit' | 'pre' | 'resize-out' | 'resize-in';

export function BuddyChatApp({ seed }: { seed?: React.ReactNode } = {}) {
  // Entrance and exit: replayed by buddy:chat-state pushes (main delays hide for the fade).
  // Only the panel's animation class restarts; never remount the tree, which would refill the
  // conversation on every open.
  const [phase, setPhase] = useState<Phase>('enter');
  // So the chat grows out of the mascot.
  const [mascot, setMascot] = useState<'above' | 'below'>('below');
  // Hidden means idle: stop drawing streamed words until shown.
  const [shown, setShown] = useState(() => document.visibilityState === 'visible');
  // BuddyChat resets its strip and forms on a new one.
  const [opened, setOpened] = useState(0);

  // "Add an API key" and the like, from any model list here: Settings lives in the main window.
  useEffect(() => {
    const open = () => { void window.claude.buddy?.openMain?.({ providers: true }); };
    window.addEventListener('youcoded:open-model-providers', open);
    return () => window.removeEventListener('youcoded:open-model-providers', open);
  }, []);

  useEffect(() => {
    document.body.setAttribute('data-mode', 'buddy-chat');
    const onVis = () => setShown(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVis);
    const off = window.claude?.buddy?.onChatState?.((s: { visible: boolean; mascot?: 'above' | 'below'; resize?: 'out' | 'in' }) => {
      if (s.mascot) setMascot(s.mascot);
      // The size button: not an open, nothing resets.
      if (s.resize === 'out') { setPhase('resize-out'); return; }
      // 'pre' holds the panel invisible for the frame between animations, else it flashes full size.
      if (s.resize === 'in') { setPhase('pre'); requestAnimationFrame(() => setPhase('resize-in')); return; }
      if (s.visible) {
        setShown(true);
        setOpened((n) => n + 1);
        setPhase('pre');
        requestAnimationFrame(() => setPhase('enter'));
      } else {
        setPhase('exit');
      }
    });
    return () => { document.removeEventListener('visibilitychange', onVis); off?.(); };
  }, []);

  return (
    <EscCloseProvider>
    <ThemeProvider>
      {/* Its own chat store. */}
      <ChatProvider>
        {seed}
        {/* The glass chrome must be on the element the animation scales. */}
        <div
          className={`buddy-chat-panel buddy-chat-${phase}`}
          data-mascot={mascot}
          style={{ width: '100%', height: '100%' }}
        >
          <BuddyChat shown={shown} opened={opened} />
        </div>
        <AgyNoticeDialog />
      </ChatProvider>
    </ThemeProvider>
    </EscCloseProvider>
  );
}
