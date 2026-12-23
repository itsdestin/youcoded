import React from 'react';
import { WindowStrip } from './WindowStrip';

const BUTTON: React.CSSProperties = {
  padding: '6px 16px', borderRadius: 4, border: '1px solid #444', background: '#2a2a3e', color: '#ccc',
  cursor: 'pointer', fontSize: 12,
};

// The issue is public and stack paths name the person's account folder (C:\Users\Jane Doe\…, /home/jane/…).
const withoutUserName = (text: string) =>
  text.replace(/([\\/](?:Users|home)[\\/]+)(?:[^\\/\r\n:'"]+(?=[\\/])|[^\\/\s:)'"]+)/gi, '$1user');

// A plain link: the in-app report form needs the providers that may be what crashed.
const reportUrl = (error: Error) =>
  `https://github.com/itsdestin/youcoded/issues/new?title=${encodeURIComponent('YouCoded stopped working')}` +
  `&body=${encodeURIComponent(withoutUserName(error.stack ?? error.message).slice(0, 1500))}`;

// The computer asks the page before closing over running chats, and the dialog that answers is inside what
// crashed. Unanswered, the X did nothing however often it was pressed.
function CrashClosePrompt() {
  const [req, setReq] = React.useState<{ requestId: string; sessions: number; reason?: string } | null>(null);
  React.useEffect(() => window.claude?.window?.onCloseRequest?.(setReq) ?? undefined, []);
  if (!req) return null;
  const answer = (close: boolean) => {
    void window.claude?.window?.answerClose?.(close ? { requestId: req.requestId, close, reopen: true } : { requestId: req.requestId, close });
    setReq(null);
  };
  return (
    <div role="alertdialog" style={{ marginTop: 20, fontSize: 12, color: '#ccc' }}>
      <div>{`${req.sessions} conversation${req.sessions === 1 ? '' : 's'} will stop and remain available to reopen.`}</div>
      <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 8 }}>
        <button style={BUTTON} onClick={() => answer(false)}>Cancel</button>
        <button style={BUTTON} onClick={() => answer(true)}>{req.reason ? 'Restart YouCoded' : 'Close window'}</button>
      </div>
    </div>
  );
}

/**
 * Outermost error boundary — renders without any provider context.
 * Inline styles only so it works even if CSS/themes fail to load.
 */
export class RootErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[RootErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{
          display: 'flex', flexDirection: 'column', alignItems: 'center',
          justifyContent: 'center', height: '100vh', position: 'relative', fontFamily: 'system-ui, sans-serif',
          background: '#1a1a2e', color: '#ccc', padding: 24, textAlign: 'center',
        }}>
          <div style={{ fontSize: 36, marginBottom: 12 }}>:(</div>
          {/* No red words, even before any theme loads. */}
          <div style={{ fontSize: 14, fontWeight: 600, color: '#eee' }}>
            YouCoded stopped working
          </div>
          <div style={{ fontSize: 12, color: '#888', marginTop: 8, maxWidth: 400 }}>
            Something went wrong and the screen couldn’t be drawn.
          </div>
          {/* The program's own words: needed to fix it, too technical to lead with. */}
          <details style={{ fontSize: 12, color: '#888', marginTop: 8, maxWidth: 400, wordBreak: 'break-word' }}>
            <summary style={{ cursor: 'pointer' }}>Details</summary>
            {this.state.error.message}
          </details>
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 16 }}>
            <button style={BUTTON} onClick={() => this.setState({ error: null })}>Try again</button>
            <button style={BUTTON} onClick={() => location.reload()}>Reload</button>
            <button style={BUTTON} onClick={() => { void window.claude?.shell?.openExternal(reportUrl(this.state.error!)); }}>Report bug</button>
          </div>
          <CrashClosePrompt />
          <WindowStrip />
        </div>
      );
    }
    return this.props.children;
  }
}
