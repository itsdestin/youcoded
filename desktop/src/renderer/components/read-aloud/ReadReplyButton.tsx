// Read aloud is a right-click choice, which a keyboard or screen reader cannot make on a reply: this is their way to it.
// Shown only while the keyboard is on it, so the reply itself carries no button.
import { MenuIcon } from '../context-menu/menu-icons';
import { buttonClasses } from '../ui/Button';
import { readAloud } from './instance';
import { speakableFromElement } from './speakable';

export function ReadReplyButton() {
  const read = (from: HTMLElement) => {
    const reply = from.closest<HTMLElement>('[data-read-key]');
    if (!reply) return;
    const key = reply.dataset.readKey!;
    if (readAloud().readingKey() === key) void readAloud().stop();
    else void readAloud().start(key, speakableFromElement(reply), reply.dataset.readSession ?? null);
  };
  return (
    // In the bubble's own corner padding, so it adds no height.
    <span data-read-reply data-message-find-ignore data-no-read className="absolute bottom-1 right-1 flex">
      <span className="sr-only focus-within:not-sr-only focus-within:rounded-md focus-within:bg-inset">
        {/* Not <Button>: it builds a hover hint even with none to show, and this sits on every reply in the chat. */}
        <button type="button" className={buttonClasses('ghost', 'icon-sm')} aria-label="Read aloud" onClick={(e) => read(e.currentTarget)}>
          <MenuIcon name="speak" className="w-3 h-3" />
        </button>
      </span>
    </span>
  );
}
