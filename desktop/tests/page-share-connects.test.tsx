// @vitest-environment jsdom
// The "Connects to" box of a page about to be added must say what the page will do, as its first-open card does.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { ConnectsContent } from '../src/renderer/components/pages/sharing/SharePieces';

afterEach(cleanup);
const box = () => document.querySelector('[data-share-connects]') as HTMLElement;

describe('ConnectsContent', () => {
  it('joins a sentence and its limit without a full stop before the dot', () => {
    render(<ConnectsContent lines={[{ id: 'bank', kind: 'plaid', environment: 'production' } as any]} />);
    expect(box().textContent).toContain('using your Plaid keys');
    expect(box().textContent).toContain('Cannot move money');
    expect(box().textContent).not.toContain('. ·');
  });

  it('lists what a service line may do after "only to:"', () => {
    render(<ConnectsContent lines={[{ id: 'cal', kind: 'key', service: 'Calendar', address: 'cal.example.com', access: 'full',
      allow: [{ method: 'GET', path: '/events', does: 'See your events' }, { method: 'POST', path: '/events', does: 'Add events' }] } as any]} />);
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['See your events', 'Add events']);
    expect(box().textContent).toContain('Nothing else there can');
    expect(box().textContent).not.toContain('only to: ·');
  });
});
