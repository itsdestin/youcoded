// @vitest-environment jsdom
// The reference list must not promise less than a key does: Escape also stops a reply.
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import ShortcutsPopup from '../src/renderer/components/ShortcutsPopup';

afterEach(cleanup);

describe('Keyboard shortcuts list', () => {
  it('says Escape stops the reply, and lists find and zoom', () => {
    render(<ShortcutsPopup open onClose={() => {}} />);
    expect(screen.getByText('Close what’s open, or stop the reply')).toBeInTheDocument();
    expect(screen.getByText('Ctrl + F')).toBeInTheDocument();
    expect(screen.getByText('Ctrl + plus/minus/0')).toBeInTheDocument();
  });
});
