// @vitest-environment jsdom
// The opened list of a reply's steps draws only a window of them, in the order they happened, and stays with the newest
// one until the reader takes over.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ToolCallState } from '../src/shared/types';

vi.mock('../src/renderer/components/ToolCard', () => ({ default: ({ tool }: { tool: ToolCallState }) => <button data-step={tool.toolUseId}>{tool.toolUseId}</button> }));
vi.mock('../src/renderer/components/MarkdownContent', () => ({ default: ({ content }: { content: string }) => <p>{content}</p> }));
import { StepList, type Step } from '../src/renderer/components/tool-card/StepList';

const steps = (n: number): Step[] => Array.from({ length: n }, (_, i) => ({ tool: { toolUseId: `s${i}` } as ToolCallState }));
const drawn = () => [...document.querySelectorAll('[data-step]')].map((e) => e.getAttribute('data-step'));
const list = () => screen.getByTestId('step-list');

// jsdom has no layout: each row is 30px in a 330px box, and scrollTop stops at the bottom like a browser's.
let top = 0;
beforeEach(() => {
  top = 0;
  const height = (el: Element) => el.children.length * 30;
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return height(this); });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(330);
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => top);
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (this: Element, v: number) { top = Math.max(0, Math.min(v, height(this) - 330)); });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const scrollTo = (v: number) => { top = v; fireEvent.scroll(list()); };

describe('StepList', () => {
  it('draws at most two chunks of a thousand steps, finished or working, and more on scrolling', () => {
    render(<StepList steps={steps(1000)} sessionId="s" working={false} />);
    expect(drawn()).toHaveLength(50);
    expect(drawn()[0]).toBe('s0');
    scrollTo(50 * 30 - 330);
    expect(drawn()).toHaveLength(100);
    cleanup();

    const r = render(<StepList steps={steps(1000)} sessionId="s" working />);
    expect(drawn().length).toBeLessThanOrEqual(100);
    expect(drawn().at(-1)).toBe('s999');
    // A long run watched from its start does not pile up either.
    for (let n = 1010; n <= 1500; n += 10) r.rerender(<StepList steps={steps(n)} sessionId="s" working />);
    expect(drawn().length).toBeLessThanOrEqual(100);
    expect(drawn().at(-1)).toBe('s1499');
  });

  it('shows reasoning where it happened, opening to its words', () => {
    render(<StepList steps={[{ tool: { toolUseId: 'a' } as ToolCallState }, { reasoning: { id: 'r', content: 'because' } }, { tool: { toolUseId: 'b' } as ToolCallState }]} sessionId="s" working={false} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['a', 'Reasoning', 'b']);
    fireEvent.click(screen.getByRole('button', { name: 'Reasoning' }));
    expect(screen.getByText('because')).toBeTruthy();
  });

  it('brings an opened step whole into view, and leaves the list alone when one closes', () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { setTimeout(() => cb(0)); return 0; });
    vi.useFakeTimers();
    const box = (t: number, b: number) => ({ top: t, bottom: b }) as DOMRect;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) { return this.classList.contains('step-box') ? box(250, 400) : box(0, 330); });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000);
    vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation((v: number) => { top = v; });
    render(<StepList steps={[{ reasoning: { id: 'whole', content: 'because' } }]} sessionId="s" working={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reasoning' }));
    vi.runAllTimers();
    expect(top).toBe(94);
    fireEvent.click(screen.getByRole('button', { name: 'Reasoning' }));
    vi.runAllTimers();
    expect(top).toBe(94);
    vi.useRealTimers();
  });

  it('follows the newest step while working, and stops once a step is clicked', () => {
    const r = render(<StepList steps={steps(20)} sessionId="s" working />);
    expect(top).toBe(20 * 30 - 330);
    r.rerender(<StepList steps={steps(25)} sessionId="s" working />);
    expect(top).toBe(25 * 30 - 330);
    fireEvent.click(screen.getByText('s20'));
    r.rerender(<StepList steps={steps(40)} sessionId="s" working />);
    expect(top).toBe(25 * 30 - 330);
    expect(drawn()).toContain('s39');
  });

  it('stops following when the reader scrolls up, and follows again from the bottom', () => {
    const r = render(<StepList steps={steps(40)} sessionId="s" working />);
    scrollTo(300);
    r.rerender(<StepList steps={steps(45)} sessionId="s" working />);
    expect(top).toBe(300);
    scrollTo(45 * 30 - 330);
    r.rerender(<StepList steps={steps(50)} sessionId="s" working />);
    expect(top).toBe(50 * 30 - 330);
  });

  it('older steps load above without moving what is being read', () => {
    render(<StepList steps={steps(1000)} sessionId="s" working />);
    const before = drawn().length;
    scrollTo(60);
    expect(drawn().length).toBe(before + 50);
    expect(top).toBe(60 + 50 * 30);
  });
});
