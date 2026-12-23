// @vitest-environment jsdom
// The shared fold-out row opens inside its own box, never as a sibling below it.
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { FoldRow } from '../src/renderer/components/ui';

describe('FoldRow', () => {
  it('shows its content inside the same box as its header row', () => {
    render(<FoldRow title="Sync log"><p>line one</p></FoldRow>);
    const header = screen.getByRole('button', { name: 'Sync log' });
    fireEvent.click(header);
    const box = header.parentElement!;
    expect(box.contains(screen.getByText('line one'))).toBe(true);
  });
});
