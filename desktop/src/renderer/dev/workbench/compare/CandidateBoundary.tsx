// A throw during render unmounts the whole React root, so one broken candidate would blank every pane.
// Error boundaries must be classes.
import React from 'react';

interface Props { children: React.ReactNode; label?: string }
interface State { error: Error | null }

export class CandidateBoundary extends React.Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[compare] candidate threw while rendering', this.props.label ?? '', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    // The real thrown message and stack head, never a guessed cause.
    const head = (error.stack ?? '').split('\n').slice(0, 4).join('\n');
    return (
      <div className="rounded-lg border border-red-500/40 bg-inset p-3 text-2xs text-fg-2 overflow-auto">
        <p className="font-medium text-red-400 mb-1">
          This candidate threw while rendering{this.props.label ? ` (${this.props.label})` : ''}.
        </p>
        <p className="mb-2">{error.message || String(error)}</p>
        {head && <pre className="whitespace-pre-wrap text-3xs text-fg-muted leading-snug">{head}</pre>}
      </div>
    );
  }
}
