import React from 'react';
import { ErrorState } from './ui';
import { BugReportPopup, type ReportContext } from './development/BugReportPopup';

interface Props {
  /** Label shown in the fallback UI so users know which panel failed */
  name: string;
  children: React.ReactNode;
  /** A whole screen: cover the app's area and offer Close. */
  overlay?: boolean;
  /** Overlay only: the screen's own close. */
  onClose?: () => void;
  /** A change forgets the crash. */
  resetOn?: unknown;
  /** Draw nothing on a crash (mounted but closed screen). */
  quiet?: boolean;
}

interface State {
  error: Error | null;
  /** Bug report from this crash, or null. */
  report: ReportContext | null;
}

export default class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null, report: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetOn !== this.props.resetOn) this.setState({ error: null });
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error(`[ErrorBoundary:${this.props.name}]`, error, info.componentStack);
  }

  render() {
    if (this.state.error && this.props.quiet) return null;
    if (this.state.error) {
      const raw = this.state.error.message || String(this.state.error);
      // Unknown cause (docs/error-message-standards.md): Report bug, Diagnose, Try again, and the
      // raw message under Details.
      return (
        // A screen's box is fixed, so it leaves no box in the page flow once closed.
        <div className={this.props.overlay ? 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-canvas' : 'flex items-center justify-center h-full p-4'}>
          <div className="w-full max-w-md space-y-2">
            <ErrorState
              title={`${this.props.name} stopped working`}
              explainer="Something went wrong while showing this part of the app. Try again, or report it so it can be fixed."
              onRetry={() => this.setState({ error: null })}
              onReportBug={() => this.setState({ report: { surface: this.props.name, error: raw } })}
              onDiagnose={() => this.setState({ report: { surface: this.props.name, error: raw, diagnose: true } })}
              moreActions={this.props.overlay && this.props.onClose ? [{ label: 'Close', onClick: () => { this.props.onClose?.(); this.setState({ error: null }); } }] : undefined}
          details={raw}
            />
          </div>
          <BugReportPopup open={!!this.state.report} onClose={() => this.setState({ report: null })} context={this.state.report ?? undefined} />
        </div>
      );
    }
    return this.props.children;
  }
}
