// @vitest-environment jsdom
// The clock sentence is on screen once: the floating notice waits while the box on Devices says it, and comes back after.
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import FloatingNotices from '../src/renderer/components/FloatingNotices';
import { resetFloatingNotices, showNeedsYou, holdNeedsYouKey } from '../src/renderer/state/floating-notices';

afterEach(() => { cleanup(); resetFloatingNotices(); });

describe('a held notice', () => {
  it('is not drawn while held, others still are, and it returns on release', () => {
    render(<FloatingNotices />);
    let release = () => {};
    act(() => { showNeedsYou({ key: 'k', message: 'held one' }); showNeedsYou({ message: 'other one' }); release = holdNeedsYouKey('k'); });
    expect(screen.queryByText('held one')).toBeNull();
    expect(screen.getByText('other one')).toBeTruthy();
    act(() => release());
    expect(screen.getByText('held one')).toBeTruthy();
  });
});
