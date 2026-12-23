import { useState } from 'react';
import { Button } from '../ui';
import { BuddyNewSessionForm } from './BuddyNewSessionForm';
import { BuddyResumeList } from './BuddyResumeList';

/**
 * The buddy's no-session screen: New session and Resume, each opening in place
 * (BuddyNewSessionForm, BuddyResumeList). No mascot: the floater beside it is the mascot.
 */
interface Props {
  /** Fires for a new AND a resumed session. */
  onSessionCreated: (sessionId: string) => void;
}

type Pane = 'buttons' | 'new' | 'resume';

export function BuddyWelcome({ onSessionCreated }: Props) {
  const [pane, setPane] = useState<Pane>('buttons');

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        // Open panes need the full height.
        justifyContent: pane === 'buttons' ? 'center' : 'flex-start',
        height: '100%',
        gap: 10,
        padding: '0 16px',
      }}
    >
      {pane === 'buttons' && (
        <>
          <p style={{ fontSize: 14, color: 'var(--fg-muted)', margin: 0 }}>No active session</p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, width: '100%', marginTop: 4 }}>
            {/* panel-glass: panel translucency on wallpaper themes, like the main welcome screen. */}
            <Button
              variant="primary"
              size="lg"
              className="panel-glass w-full"
              onClick={() => setPane('new')}
            >
              New session
            </Button>
            <Button
              variant="secondary"
              size="lg"
              className="panel-glass w-full"
              onClick={() => setPane('resume')}
            >
              <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <span>Resume session</span>
            </Button>
          </div>
        </>
      )}

      {pane === 'new' && (
        <div className="layer-surface" style={{ width: '100%', padding: 12, marginTop: 4 }}>
          <BuddyNewSessionForm
            onCreated={onSessionCreated}
            onCancel={() => setPane('buttons')}
          />
        </div>
      )}

      {pane === 'resume' && (
        <div
          className="layer-surface"
          style={{ width: '100%', padding: 12, marginTop: 4, display: 'flex', flexDirection: 'column', minHeight: 0, maxHeight: '100%' }}
        >
          <BuddyResumeList
            onResumed={onSessionCreated}
            onCancel={() => setPane('buttons')}
          />
        </div>
      )}
    </div>
  );
}
