// A past chat, open to read, on the phone (built 2026-12-06; youcoded-dev
// docs/active/design/2026-11-04-narrow-screens/phone-build.walkthrough.json W-3).
//
// Tapping a chat under "Previous sessions" in the phone menu opens it here. Nothing restarts: no Claude
// session, no cost, nothing joins Active sessions. Back returns to the menu. Sending a message is what
// continues it: the chat restarts exactly as Resume restarts it, and the message is sent into it
// (state/past-chat-reader.ts says how the message waits for the restarted chat's own box).
//
// WHY it looks like the live chat (Destin on the walkthrough: "visually, it should look more like a real
// full live/active chat window"): the messages are drawn by SessionPreviewPane, which renders the chat's
// OWN message components; the bar on top has the live bar's height and type; the box at the bottom has
// the live message box's shape. Only the back arrow and the "Past chat" line say what it is.
import React, { useEffect, useRef, useState } from 'react';
import SessionPreviewPane from './SessionPreviewPane';
import { Button, Tooltip } from './ui';
import { FOCUS_RING } from './ui/Button';
import { BackIcon } from './Icons';
import { closePastChat, openPastChat, pastChatDraft, usePastChatReading, type PastChat } from '../state/past-chat-reader';
import { usePhoneLayout } from '../hooks/use-phone-layout';
import { useEscClose } from '../hooks/use-esc-close';
import { useScreenOpen, ScreenMark } from '../shoot-mode';

export default function PastChatReader({ onBack, onContinue }: {
  /** Back: close the reader and show the menu again. */
  onBack: () => void;
  /** Send: restart this chat and send `text` into it. */
  onContinue: (chat: PastChat, text: string) => void;
}) {
  const chat = usePastChatReading();
  const phone = usePhoneLayout();
  // Photo-only build: `shoot` opens a practice past chat by name.
  useScreenOpen('chat/past-chat', () => {
    void (window as any).claude.session.browse().then((rows: PastChat[]) => {
      const r = rows[rows.length - 1];
      if (r) openPastChat(r);
    });
  });
  // The reader belongs to the phone layout: a window widened past it drops back to the chat.
  useEffect(() => { if (chat && !phone) closePastChat(); }, [chat, phone]);
  useEscClose(!!chat, onBack);
  if (!chat || !phone) return null;
  return <Reader key={chat.sessionId} chat={chat} onBack={onBack} onContinue={onContinue} />;
}

function Reader({ chat, onBack, onContinue }: { chat: PastChat; onBack: () => void; onContinue: (chat: PastChat, text: string) => void }) {
  // Starts with any words whose continue did not happen, so nothing typed is lost (code review F2).
  const [text, setText] = useState(pastChatDraft);
  const box = useRef<HTMLTextAreaElement>(null);
  const send = (e?: React.FormEvent) => {
    e?.preventDefault();
    const words = text.trim();
    if (!words) return;
    onContinue(chat, words);
  };
  // Grow with the words, up to about six lines, like the live box.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
  }, [text]);
  const folder = chat.projectPath.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? '';
  return (
    // Above the session menu (z-[9000]) and below popups; bottom follows any on-screen keyboard.
    <div
      role="dialog"
      aria-label={`Past chat: ${chat.name}`}
      className="fixed inset-x-0 top-0 z-[9001] flex flex-col bg-canvas"
      style={{ bottom: 'var(--kb-offset, 0px)' }}
    >
      <ScreenMark name="chat/past-chat" />
      {/* WHY its own solid bar, not the live `header-bar` class (first photograph, 2026-12-06): themes float and
          tint that class, and with nothing behind it to blur the past messages read through the name. Same height
          and type; the tapered line under it is the guide's one allowed divider. */}
      <div className="relative z-10 flex items-center gap-1 h-10 px-2 shrink-0 select-none bg-canvas">
        <Tooltip text="Back to the menu" placement="bottom">
          <button
            type="button"
            onClick={onBack}
            aria-label="Back to the menu"
            className={`coarse-hit p-2 rounded-sm text-fg-muted hover:text-fg hover:bg-inset transition-colors shrink-0 ${FOCUS_RING}`}
          >
            <BackIcon />
          </button>
        </Tooltip>
        <div className="flex flex-col min-w-0 leading-tight">
          <span className="truncate text-sm text-fg">{chat.name}</span>
          <span className="truncate text-3xs text-fg-muted">Past chat{folder ? ` · ${folder}` : ''}</span>
        </div>
      </div>
      <div className="tapered-rule" />
      <div className="flex-1 min-h-0">
        <SessionPreviewPane
          provider={chat.provider === 'native' ? 'native' : 'claude'}
          id={chat.sessionId}
          title={chat.name}
          projectSlug={chat.projectSlug}
          backdrop={false}
        />
      </div>
      <div className="px-2 pb-1 shrink-0">
        <form onSubmit={send} className="flex items-center gap-1.5 bg-inset rounded-xl px-2 py-2">
          <textarea
            ref={box}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
            rows={1}
            placeholder="Send a message to continue"
            aria-label="Send a message to continue this chat"
            className="flex-1 min-w-0 resize-none bg-transparent outline-none text-sm text-fg leading-snug placeholder:text-fg-muted break-words"
            style={{ fontFamily: 'inherit' }}
          />
          <Button type="submit" size="icon" aria-label="Send and continue this chat" disabled={!text.trim()} className="shrink-0 disabled:opacity-30">
            <svg className="w-4 h-4 text-on-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h14M12 5l7 7-7 7" />
            </svg>
          </Button>
        </form>
      </div>
    </div>
  );
}
