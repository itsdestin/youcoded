// "Create a page" / "Make a page" / a card's pencil: the shared new-session form in a dialog,
// with the page-builder command waiting in the composer. App adopts the created session.
import { useCallback, useRef, useState } from 'react';
import { Dialog } from '../ui/Dialog';
import { CARD_LEVEL_1 } from '../ui/cardLevels';
import { SectionLabel } from '../ui/SectionLabel';
import { BuddyNewSessionForm } from '../buddy/BuddyNewSessionForm';
import { markCaretAtStart } from './page-prompt-caret';

export interface PageCreateRequest {
  initialInput: string;
  /** Else the saved default. */
  cwd?: string;
  title: string;
  /** Also reused by the Projects screen's Ask Your Assistant. */
  subtitle?: string;
  /** Set only for a page's start-session request. */
  fromPage?: string;
  /** Shoot-screen name when not a page request. */
  screen?: string;
  /** The new chat must be what shows. */
  closeSettingsOnCreate?: boolean;
  /** Asked from a full screen (Marketplace): leave it for the new chat. */
  leaveScreen?: boolean;
}

/** "Build new theme with Claude" when no chat is open. */
export const THEME_NEW_CHAT: PageCreateRequest = {
  title: 'Build a new theme',
  subtitle: 'Pick where the conversation starts and which model builds your theme.',
  initialInput: '/theme-builder ',
  screen: 'settings/theme-new-chat',
  closeSettingsOnCreate: true,
};

/** Handed to App after PageHost checked the frame, approval and message. */
export interface PageStartSessionRequest {
  /** Never sent until the person presses Enter. */
  prompt: string;
  /** Undefined = saved default. */
  cwd?: string;
  pageName: string;
}

function startSessionRequest({ prompt, cwd, pageName }: PageStartSessionRequest): PageCreateRequest {
  return { title: 'Start a conversation', subtitle: `From ${pageName}`, initialInput: prompt, cwd, fromPage: pageName };
}

/**
 * A page's request while the window is open is turned down, never swapped in: swapping reset
 * what the person was choosing. Read the ref, so two requests in one tick still see it open.
 */
export function usePageCreate() {
  const [request, setRequest] = useState<PageCreateRequest | null>(null);
  const openRef = useRef(false);
  const set = useCallback((r: PageCreateRequest | null) => { openRef.current = r !== null; setRequest(r); }, []);
  const offerFromPage = useCallback((r: PageStartSessionRequest): boolean => {
    if (openRef.current) return false;
    // The chat's caret starts at the top of the message.
    markCaretAtStart(r.prompt);
    set(startSessionRequest(r));
    return true;
  }, [set]);
  return [request, set, offerFromPage] as const;
}

export function PageCreateDialog({ request, onCreated, onCancel, onManageProjects }: {
  request: PageCreateRequest | null;
  onCreated: (info: unknown) => void;
  onCancel: () => void;
  onManageProjects: () => void;
}) {
  if (!request) return null;
  return (
    // Layer 3: the library may be under it. `screen` is photo-only.
    <Dialog screen={request.screen ?? (request.title.startsWith('Edit ') ? 'pages/library/edit' : 'pages/create')} open onClose={onCancel} layer={3} size="panel" title={request.title} subtitle={request.subtitle ?? (request.initialInput === '/page-builder '
      // A new page's chat opens with only the command in the box; say what goes after it.
      ? 'Pick a folder and a model. Then describe your page in the message box and press Enter.'
      : 'Pick where the conversation starts and which model builds it.')}>
      <div className={`${CARD_LEVEL_1} p-3`}>
        {request.fromPage !== undefined && <PageMessagePreview text={request.initialInput} pageName={request.fromPage} />}
      <BuddyNewSessionForm
        key={request.initialInput + (request.cwd ?? '')}
        initialInput={request.initialInput}
        initialCwd={request.cwd}
        onManageProjects={onManageProjects}
        size="md"
        onCreated={(_id, info) => onCreated(info)}
        onCancel={onCancel}
      />
      </div>
    </Dialog>
  );
}

/**
 * The person reads a page's message before choosing anything: plain text only (a page wrote
 * it), in a scrollable, focusable well.
 */
function PageMessagePreview({ text, pageName }: { text: string; pageName: string }) {
  const label = `Message from ${pageName}`;
  return (
    <div className="mb-3">
      <SectionLabel className="mb-1">{label}</SectionLabel>
      {/* Fill and border on the outer box, so only the text scrolls under the fade. */}
      <div className="bg-well border border-edge-dim rounded-lg focus-within:border-accent">
        <div
          role="region"
          aria-label={label}
          tabIndex={0}
          className="scroll-mask max-h-40 overflow-y-auto px-3 py-2 text-xs text-fg-2 whitespace-pre-wrap break-words select-text focus:outline-none"
        >{text}</div>
      </div>
      <p className="text-2xs text-fg-muted mt-1 mb-0">It waits in the message box until you press Enter.</p>
    </div>
  );
}
