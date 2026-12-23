// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { render, cleanup, screen } from '@testing-library/react';

vi.mock('../src/renderer/components/SessionPreviewPane', () => ({
  default: (p: { bottomInset?: number }) => <div data-testid="preview">{p.bottomInset ?? 0}</div>,
}));
vi.mock('../src/renderer/components/SessionDrawer', () => ({ SessionDrawer: () => null }));
vi.mock('../src/renderer/hooks/useActiveProject', () => ({ useActiveProject: () => null }));
vi.mock('../src/renderer/hooks/use-narrow-viewport', () => ({ useNarrowViewport: () => false }));
import PendingHandoffView from '../src/renderer/components/PendingHandoffView';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const tab = { tabId: 't', provider: 'claude', conversationId: 'c', name: 'n', projectSlug: 'p', cwd: '/x' };

// The band floats over the foot of the saved conversation: without room under it the newest reply can't be read.
describe('PendingHandoffView', () => {
  it.each(['failed', 'waiting', 'incomplete'])('leaves room for the %s band under the conversation', (phase) => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) { return this.classList.contains('handoff-freshness-toast') ? 52 : 0; });
    render(<PendingHandoffView tab={{ ...tab, phase } as any} visible onRetry={() => {}} onContinue={() => {}} drawerOpen={false} expanded={false} gamePane={null} />);
    expect(screen.getByTestId('preview')).toHaveTextContent('52');
  });
});
