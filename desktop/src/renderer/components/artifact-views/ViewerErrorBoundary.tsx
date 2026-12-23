import React from 'react';
import { Button } from '../ui';

// Catches what <Suspense> cannot: lazy chunk-load failures and render crashes, which would
// otherwise blank the app. Keyed by artifact, so a file switch retries.
interface Props {
  path: string;
  children: React.ReactNode;
}

export class ViewerErrorBoundary extends React.Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[ViewerErrorBoundary] viewer crashed', this.props.path, error);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex flex-col items-center justify-center h-full p-8 text-fg-muted text-sm text-center">
          <p className="mb-2">Couldn’t display this file.</p>
          <p className="mb-4 font-mono text-xs break-all">{this.props.path}</p>
          <Button variant="secondary" onClick={() => this.setState({ error: null })}>
            Try again
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}
