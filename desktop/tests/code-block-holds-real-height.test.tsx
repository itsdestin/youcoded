// @vitest-environment jsdom
// An undrawn code block (content-visibility: auto) must hold its real height, or everything below jumps when a
// fast scroll draws it. jsdom has no layout, so the two halves are pinned separately (line count on the block,
// stylesheet turning it into height); the first-draw-stability journey proves the pixels.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { join } from 'path';
import { RENDERER, readSource } from './helpers/guard-scope';
import MarkdownContent, { codeLineCount, placeholderRem } from '../src/renderer/components/MarkdownContent';

afterEach(cleanup);

describe('codeLineCount', () => {
  it('counts lines the way a <pre> shows them: a final newline starts no new line', () => {
    expect(codeLineCount('')).toBe(1);
    expect(codeLineCount('a')).toBe(1);
    expect(codeLineCount('a\n')).toBe(1);
    expect(codeLineCount('a\nb')).toBe(2);
    expect(codeLineCount('a\nb\n')).toBe(2);
    expect(codeLineCount('a\n\nb')).toBe(3);
  });
});

describe('a code block carries the height its placeholder comes from', () => {
  const fence = '```ts\n' + Array.from({ length: 43 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n```';
  it('sets contain-intrinsic-height inline: 1.25rem per line plus the 1.5rem the <pre> pads', () => {
    const { container } = render(<MarkdownContent content={fence} />);
    const block = container.querySelector('.yc-code-block') as HTMLElement;
    expect(block).not.toBeNull();
    // 43 * 1.25 + 1.5 = 55.25rem
    expect(placeholderRem(43)).toBe(55.25);
    expect(block.getAttribute('style') ?? '').toMatch(/contain-intrinsic-height:\s*auto 55\.25rem/);
  });
  it('sets NO custom property on the block (an inherited one restyles every coloured span inside it on each change)', () => {
    // WHY: --yc-lines was set here and changed with every streamed line; being inherited, it made the browser re-check the
    // style of every descendant (3.3 s of style recalculation per 6 s on a 2,000-line fence; typing 61 ms vs 12 ms).
    const { container } = render(<MarkdownContent content={fence} />);
    const block = container.querySelector('.yc-code-block') as HTMLElement;
    expect(block.getAttribute('style') ?? '').not.toMatch(/--/);
    expect(block.style.getPropertyValue('--yc-lines')).toBe('');
  });
});

describe('a long fence that closes while being streamed', () => {
  it('keeps its <pre> and replaces what is inside as one piece', () => {
    const open = '```ts\n' + Array.from({ length: 60 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
    const view = render(<MarkdownContent content={'```ts\n'} incremental live />);
    view.rerender(<MarkdownContent content={open} incremental live />);
    const pre = view.container.querySelector('pre')!;
    const code = pre.querySelector('code')!;
    // The last lines are react-markdown's own nodes; patched into the whole block they would be reused, and every
    // other new node slotted in one at a time.
    const tail = [...code.childNodes].filter((n) => !(n as Element).classList?.contains('yc-fence-chunk'));
    expect(code.querySelector('.yc-fence-chunk')).not.toBeNull();
    expect(tail.length).toBeGreaterThan(0);
    view.rerender(<MarkdownContent content={open + '```\n'} incremental live />);
    expect(view.container.querySelector('pre')).toBe(pre);
    expect(code.querySelector('.yc-fence-chunk')).toBeNull();
    expect(tail.filter((n) => n.isConnected)).toEqual([]);
    expect(code.textContent).toContain('const v0 = 0;');
  });
});

describe('the stylesheet no longer computes the height from an inherited custom property', () => {
  const css = readSource(join(RENDERER, 'styles', 'globals.css'));
  const rule = css.match(/\.yc-code-block \{[^}]*\}/s)?.[0] ?? '';
  it('keeps content-visibility and never reads --yc-lines', () => {
    expect(rule).toContain('content-visibility: auto');
    expect(css).not.toMatch(/var\(--yc-lines/);
  });
  it('no longer guesses one flat height for every block (the inline height overrides the fallback)', () => {
    expect(rule).not.toMatch(/contain-intrinsic-size:\s*auto 8rem/);
  });
});
