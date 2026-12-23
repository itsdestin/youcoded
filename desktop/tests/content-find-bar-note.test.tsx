// @vitest-environment jsdom
// Find in chat only searches the messages loaded so far, and Ctrl+F on an open bar must return to it.
import { useRef } from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen } from '@testing-library/react';
import { ContentFindBar } from '../src/renderer/components/ContentFindBar';

afterEach(cleanup);

function Harness(p: { countNote?: string; focusRequest?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  return (<><div ref={ref}>hello</div><button type="button">elsewhere</button>
    <ContentFindBar containerRef={ref} onClose={() => {}} resetKey="a" {...p} /></>);
}

describe('find bar', () => {
  it('says what was searched beside a count, only once something is typed', () => {
    render(<Harness countNote="recent messages only" />);
    expect(screen.queryByText('recent messages only')).toBeNull();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'zzz' } });
    expect(screen.getByText('recent messages only')).toBeTruthy();
  });
  it('takes the keyboard back and selects its text when Find is asked for again', () => {
    const view = render(<Harness focusRequest={0} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'hello' } });
    screen.getByText('elsewhere').focus();
    view.rerender(<Harness focusRequest={1} />);
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
  });
});
