import React from 'react';
import { ErrorState } from './ui';
import { BugReportPopup } from './development/BugReportPopup';
import type { ReportContext } from './development/ReportDesign';

interface Props {
  /** Label shown in the fallback UI so users know which panel failed */
  name: string;
  children: React.ReactNode;
  /** A whole screen (Settings, Marketplace…): the notice covers the app's area and offers Close, so a crash never strands the person. */
  overlay?: boolean;
  /** Overlay only: how to leave the screen that crashed (the screen's own close). */
  onClose?: () => void;
  /** When this changes the crash is forgotten, so a screen that is closed and opened again gets a fresh try. */
  resetOn?: unknown;
  /** Draw nothing on a crash (a screen that is mounted but closed); `resetOn` gives it a fresh try when it opens. */
  quiet?: boolean;
}

interface State {
  error: Error | null;
  /** The bug report opened from this crash (Report bug / Diagnose), or null. */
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
      // WHY the "we don't know why" shape (final review F19; docs/error-message-standards.md
      // shape 2; guide "Status and notices"): a render crash has no known cause, so the box
      // says so in plain words with a bold title in the normal colour, offers Report bug and
      // Diagnose (both hand the real message to the bug report) beside Try again, and keeps
      // JavaScript's own words under a Details fold — they were the sentence.
      return (
        // WHY fixed for a screen: a screen that crashed while open must not leave a box in the page's flow once closed, and must sit
        // where the screen itself did (iPhone lifecycle fix, webkit-code W2).
        <div className={this.props.overlay ? 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-canvas' : 'flex items-center justify-center h-full p-4'}>
          <div className="w-full max-w-md space-y-2">
            <ErrorState
              title={`${this.props.name} stopped working`}
              explainer="Something went wrong while showing this part of the app. Try again, or report it so it can be fixed."
              onRetry={() => this.setState({ error: null })}
              onReportBug={() => this.setState({ report: { surface: this.props.name, error: raw } })}
              onDiagnose={() => this.setState({ report: { surface: this.props.name, error: raw, diagnose: true } })}
              moreActions={this.props.overlay && this.props.onClose ? [{ label: 'Close', onClick: () => { this.props.onClose?.(); this.setState({ error: null }); } }] : undefined}
              details={raw} // popup-cards-8#Q-1: Details sits inside the error box, everywhere
            />
          </div>
          <BugReportPopup open={!!this.state.report} onClose={() => this.setState({ report: null })} context={this.state.report ?? undefined} />
        </div>
      );
    }
    return this.props.children;
  }
}
