// The New session form and the Resume / New session row under the All sessions menu.
import { openModelSettings } from '../model/ChooseHowPowered';
import { Button, CloseButton, Toggle } from '../ui';
import { CARD_LEVEL_1 } from '../ui/cardLevels';
import { useArtifactDispatch } from '../../state/ArtifactContext';
import { NewSessionFields, useNewSessionForm } from '../NewSessionForm';
import { takeDroppedFocus } from '../ui/use-dialog-focus';

/** The foot of the All sessions menu: the New session form, or the Resume and New session buttons. */
export function SessionMenuFooter({ form, showNewForm, closeForm, openNewForm, closeMenu, phone, viewer, detachAvailable,
  launchInNewWindow, setLaunchInNewWindow, onCreate, onOpenResumeBrowser }: {
  form: ReturnType<typeof useNewSessionForm>;
  showNewForm: boolean;
  closeForm: () => void;
  openNewForm: () => void;
  closeMenu: () => void;
  phone: boolean;
  viewer?: boolean;
  detachAvailable: boolean;
  launchInNewWindow: boolean;
  setLaunchInNewWindow: (v: boolean) => void;
  onCreate: () => void;
  onOpenResumeBrowser: () => void;
}) {
  const artifactDispatch = useArtifactDispatch(); // dispatch only: never redraws for artifact state
  const { willSkip } = form;
  return showNewForm ? (
      // On the phone: not flex-1 (sharing height with the list leaves the form floating mid-screen), and its own
      // first-level card with a "New session" heading and a ✕ back to the list, so it reads as one menu.
      <div
        ref={takeDroppedFocus}
        role="group"
        aria-label="New session"
        className={`scroll-mask relative overflow-y-auto overflow-x-hidden min-h-0 scrollbar-none p-3 ${phone ? `flex-none ${CARD_LEVEL_1} mx-3 mb-2` : 'flex-1 rounded-b-lg'} flex flex-col gap-2`}
        // WHY paddingBottom: while the phone's tab bar is raised it covers the form's foot; --tab-raise (set by PhoneTabBar)
        // pads the scroll end by that much so Create session can still be scrolled clear of the bar.
        style={{ maxHeight: 'var(--session-menu-available-height)', ...(phone ? { paddingBottom: 'calc(0.75rem + var(--tab-raise, 0px))' } : {}) }}
      >
        {phone && (
          <div className="flex items-center justify-between gap-2 -mt-1 -mr-1">
            <h3 className="text-sm font-semibold text-fg">New session</h3>
            <CloseButton onClick={closeForm} label="Back to chats" />
          </div>
        )}
        {/* WHY: The creation form is another long list inside the capped
            dropdown, so this container must shrink and scroll before its
            Model, permissions, and Create controls reach the bottom edge. */}
        <NewSessionFields
          form={form}
          includeTerminal={!viewer}
          // "Manage projects…" opens Project View and closes the menu behind it. The buddy (`viewer`) has no
          // Projects screen, so its picker shows no such row.
          onManageProjects={viewer ? undefined : () => { closeMenu(); artifactDispatch({ type: 'PROJECT_VIEW_OPENED' }); }}
          onManageModels={(page) => {
            closeMenu();
            openModelSettings(page);
          }}
        />
        {/* Launch in new window — hidden on platforms without multi-window support, and in the buddy (`viewer`), which
            owns no window to launch from and ignored the switch */}
        {detachAvailable && !viewer && !form.away && (
          <div className="flex items-center justify-between">
            {/* Sentence case; the same words in aria-label, titles and hints. */}
            <label className="text-xs font-medium text-fg-muted">Launch in new window</label>
            {/* Shared Toggle (change 15) — same accent on-state as before. */}
            <Toggle
              checked={launchInNewWindow}
              onChange={setLaunchInNewWindow}
              aria-label="Launch in new window"
            />
          </div>
        )}
        {/* Skip-permissions sessions get the FILLED danger variant, so this looks identical to "Remove project":
            filled red means "stop and read this", not strictly "destroys something". Don't downgrade to
            danger-outline (the confirm-y tier) for consistency. The token pair carries an engine-derived label
            colour so a pale community red can't go white-on-pink. */}
        <Button
          variant={willSkip ? 'danger' : 'primary'}
          size="lg"
          onClick={onCreate}
          disabled={form.createBlocked}
          className="w-full py-1.5"
        >
          {form.away?.busy ? 'Creating…' : willSkip ? 'Create (dangerous)' : 'Create session'}
        </Button>
      </div>
    ) : phone ? null : (
      <div className="flex rounded-b-lg overflow-hidden">
        <button
          onClick={() => { closeMenu(); onOpenResumeBrowser(); }}
          className="flex-1 px-3 py-2 text-sm text-fg-dim hover:bg-inset hover:text-fg transition-colors flex items-center justify-center gap-1.5"
        >
          <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <span>Resume</span>
        </button>
        {/* Gradient divider */}
        <div className="w-px my-0.5" style={{ background: 'linear-gradient(to bottom, transparent, var(--fg-faint), transparent)' }} />
        <button
          onClick={openNewForm}
          className="flex-1 px-3 py-2 text-sm text-fg-dim hover:bg-inset hover:text-fg transition-colors flex items-center justify-center gap-1.5"
        >
          <span className="text-base leading-none">+</span>
          <span>New session</span>
        </button>
      </div>
  );
}
