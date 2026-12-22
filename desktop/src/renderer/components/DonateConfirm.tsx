import { Button, Dialog } from './ui';
import { openUrl } from '../open-url';

const DONATE_URL = 'https://buymeacoffee.com/itsdestin';

/** "Okay to open donation link?" L3: a confirmation gate. */
export function DonateConfirm({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;

  return (
    <Dialog
      screen="settings/donate"
      open
      onClose={onClose}
      layer={3}
      size="prompt"
      title="Support YouCoded"
      scrollBody={false}
    >
      <div className="p-5 space-y-4">
        <div className="flex items-center gap-2">
          <svg className="w-5 h-5 text-[#FFDD00] shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <path d="M7 2v2M11 2v2M15 2v2" />
            <path d="M3 8h14v8a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4V8z" />
            <path d="M17 11h2a2.5 2.5 0 0 1 0 5h-2" />
          </svg>
          <span className="text-sm font-bold text-fg">Buy Me a Coffee</span>
        </div>
        <p className="text-xs text-fg-muted">
          Donations are handled by Buy Me a Coffee. The link opens in your browser.
        </p>
        <Button
          onClick={() => {
            openUrl(DONATE_URL);
            onClose();
          }}
          className="w-full py-2.5"
        >
          Open Buy Me a Coffee
        </Button>
      </div>
    </Dialog>
  );
}
