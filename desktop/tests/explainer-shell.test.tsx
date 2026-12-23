// @vitest-environment jsdom
// desktop/tests/explainer-shell.test.tsx
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import SettingsExplainer from '../src/renderer/components/SettingsExplainer';

// Guard: the explainer renders a payload and nothing else. Header, scroll body and Esc belong to <Dialog>, or
// a caller can forget to wrap it and ship a dialog that cannot scroll.

afterEach(cleanup);

const SECTIONS = [
  { heading: 'What it does', paragraphs: ['It explains things.'] },
  { heading: 'Bullets', bullets: [{ term: 'Term', text: 'body text' }] },
];

describe('SettingsExplainer', () => {
  it('renders the payload', () => {
    render(<SettingsExplainer intro="An intro." sections={SECTIONS} />);
    expect(screen.getByText('An intro.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'What it does' })).toBeInTheDocument();
    expect(screen.getByText('It explains things.')).toBeInTheDocument();
    expect(screen.getByText('Term')).toBeInTheDocument();
  });

  it('section headings are h3, matching K1', () => {
    // The dialog title is h2, so an explainer heading must be h3 or it announces
    // as a sibling of the dialog's own name rather than as its child.
    render(<SettingsExplainer intro="i" sections={SECTIONS} />);
    expect(screen.getByRole('heading', { name: 'What it does' }).tagName).toBe('H3');
  });

  it('owns no dialog chrome', () => {
    render(<SettingsExplainer intro="i" sections={SECTIONS} />);
    expect(screen.queryByRole('heading', { level: 2 }), 'the header belongs to Dialog').toBeNull();
    expect(screen.queryByRole('button', { name: /close/i }), 'close belongs to Dialog').toBeNull();
    expect(screen.queryByRole('button', { name: /back/i }), 'back belongs to Dialog').toBeNull();
    expect(document.querySelector('.scroll-mask'), 'the scroll body belongs to Dialog').toBeNull();
  });
});

// The hosts' side is the ast-grep rules settings-explainer-no-chrome-props,
// explainer-hosts-pass-onback-showinfo and its -lifted twin (youcoded-dev scripts/ast-grep/rules/).
