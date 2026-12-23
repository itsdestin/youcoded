// @vitest-environment jsdom
// Maths in chat and Markdown previews: what is a formula, what stays text, and what copying gives back.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import katex from 'katex';
import MarkdownContent from '../src/renderer/components/MarkdownContent';
import { typeset } from '../src/renderer/components/math/MathFormula';
import { MATH_MAX_CHARS } from '../src/renderer/components/math/math-syntax';
import { startStream, advanceStream } from '../src/renderer/components/markdown-blocks';
import { selectionTextWithChipPaths, installChipCopy } from '../src/renderer/components/context-menu/chip-copy';
import { speakableFromElement, FORMULA_NOTE } from '../src/renderer/components/read-aloud/speakable';
import { ChatMessageFindIndex, resolveBodyRanges } from '../src/renderer/components/chat-message-find';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import { findQuote } from '../src/renderer/components/comments/use-quote-marks';
import { computeRanges } from '../src/renderer/components/ContentFindBar';

afterEach(cleanup);

/** The formulas found in `md`, as written, before any typesetting. */
function formulas(md: string): { source: string; display: boolean }[] {
  const { container, unmount } = render(<MarkdownContent content={md} />);
  const out = [...container.querySelectorAll('[data-math]')].map((el) => ({
    source: el.getAttribute('data-copy-path')!,
    display: el.getAttribute('data-math') === 'display',
  }));
  unmount();
  return out;
}

/** Renders and waits for the on-demand typesetter. */
async function typesetRender(md: string, props: Partial<React.ComponentProps<typeof MarkdownContent>> = {}) {
  const r = render(<MarkdownContent content={md} {...props} />);
  await waitFor(() => expect(r.container.querySelector('.katex')).not.toBeNull(), { timeout: 15_000 });
  return r;
}

describe('which text is maths', () => {
  it.each([
    ['inline \\(a^2+b^2\\) here', '\\(a^2+b^2\\)', false],
    ['mid-sentence $$E=mc^2$$ here', '$$E=mc^2$$', false],
    ['$$\n\\int_0^1 x\\,dx\n$$', '$$\n\\int_0^1 x\\,dx\n$$', true],
    ['\\[\n\\frac{a}{b}\n\\]', '\\[\n\\frac{a}{b}\n\\]', true],
    ['$$ x $$', '$$ x $$', true],
    ['The rule:\n$$\nx = 1\n$$\nand so on', '$$\nx = 1\n$$', true],
    ['\\[ x^2 \\]', '\\[ x^2 \\]', true],
    ['the sum $$a\nb = c$$ is', '$$a\nb = c$$', false],
    ['half-open $$x \\in [0, 1)$$ range', '$$x \\in [0, 1)$$', false],
    ['the point $$(a, b)$$ here', '$$(a, b)$$', false],
    ['the value \\[ x^2 \\] is', '\\[ x^2 \\]', false],
  ])('%j', (md, source, display) => {
    expect(formulas(md)).toEqual([{ source, display }]);
  });

  it.each(['So\n$$\na\n- b\n+ c\n= d\n$$', 'So\n\n$$\na\n- b\n> c\n# d\n$$'])(
    'keeps lines that start like a list, quote or heading inside the formula: %j',
    (md) => {
      expect(formulas(md)).toEqual([{ source: md.slice(md.indexOf('$$')), display: true }]);
    },
  );

  it('works inside lists, quotes and tables', () => {
    expect(formulas('- area: \\(\\pi r^2\\)\n- also\n\n  $$\n  a=b\n  $$')).toHaveLength(2);
    expect(formulas('> $$\n> a = b\n> $$')).toEqual([{ source: '$$\na = b\n$$', display: true }]);
    expect(formulas('| f |\n|---|\n| $$x^2$$ |')).toEqual([{ source: '$$x^2$$', display: false }]);
  });

  it.each([
    'It costs $5, or $10 for two ($x$ too).',
    'Prices run $5-$10 and $20+.',
    'Restaurants are $$ and bars are $$ around here.',
    'Cheap: $$. Dear: $$$.',
    'From $$5 to $$10.',
    '$$ per month, or $$',
    'Escaped \\$\\$x^2\\$\\$ stays.',
    'See note \\[1\\] and \\[see above\\].',
    '\\[1\\] Smith, J. (2020).',
    'A \\[Draft\\] stamp.',
    'An unclosed $$x^2 formula',
    'An unclosed \\(x^2 formula',
    '$$\nx^2',
    '\\[\nx^2',
    'Blank lines end it: $$a\n\nb$$',
    'Sushi ($$) and tacos ($$) are close by.',
    'Options are $$, mostly $$, rarely more.',
    'Pricey: $$. Cheaper places are $$.',
    'Nobu ($$) - Tacos ($$)',
    'Sushi Place: $$\nTaco Stand: $$',
    '**Nobu**\nPrice: $$\n**Tacos**\nPrice: $$',
    '$$\n\nx\n\n$$',
  ])('leaves %j as text', (md) => {
    expect(formulas(md)).toEqual([]);
  });

  it('never looks inside code', () => {
    const md = '`$$x^2$$` and `\\(y\\)`\n\n```tex\n$$\nx^2\n$$\n\\[ a^2 \\]\n```\n\n    $$indented^2$$\n';
    expect(formulas(md)).toEqual([]);
    const { container } = render(<MarkdownContent content={md} />);
    expect(container.querySelector('pre')!.textContent).toBe('$$\nx^2\n$$\n\\[ a^2 \\]\n');
  });

  it('gives up on a formula longer than the limit', () => {
    expect(formulas(`$$${'a+'.repeat(MATH_MAX_CHARS)}a$$`)).toEqual([]);
  });

  it.each(['$$\n- item', 'x\n$$\n- item', '$$ – mid range\n- item', '\\[\n- item', '$$\n- item\n\nlater $$'])(
    'an unclosed opener leaves the list right under it a list: %j',
    (md) => {
      expect(render(<MarkdownContent content={md} />).container.querySelector('li')).toHaveTextContent('item');
    },
  );

  it('an unclosed opener does not swallow the rest of the message', () => {
    const { container } = render(<MarkdownContent content={'$$\nstill typing\n\n## Next\n\n- item'} />);
    expect(container.querySelector('h2')).toHaveTextContent('Next');
    expect(container.querySelector('li')).toHaveTextContent('item');
    expect(container.textContent).toContain('still typing');
  });
});

describe('typesetting', () => {
  it('draws formulas with KaTeX and keeps the source for copying', async () => {
    const { container } = await typesetRender('Area \\(\\pi r^2\\)\n\n$$\n\\sum_{i=1}^{n} i\n$$');
    expect(container.querySelectorAll('.katex')).toHaveLength(2);
    expect(container.querySelector('[data-math="display"] .katex-display')).not.toBeNull();
    expect(container.querySelector('[data-math="inline"] .katex-display')).toBeNull();
  });

  it('draws them in previews and with a session too', async () => {
    const preview = await typesetRender('$$x^2$$', { preview: true });
    expect(preview.container.querySelector('button, a')).toBeNull();
    cleanup();
    await typesetRender('a \\(x_1\\) and notes/a.md', { sessionId: 's1' });
  });

  it.each([
    ['unreadable', '$$\\frac{a}$$'],
    ['an unknown command', '$$\\notacommand{x}$$'],
    ['a link', '$$\\href{https://example.com}{x}$$'],
    ['a picture', '$$\\includegraphics{https://example.com/a.png}$$'],
    ['raw attributes', '$$\\htmlData{x=1}{y}$$'],
  ])('shows %s formula as written, with no error box', (_name, source) => {
    expect(typeset(katex, source, false)).toBeNull();
  });

  it('keeps HTML inside a formula inert', async () => {
    const { container } = await typesetRender('$$x^2$$ and $$\\text{<img src=x onerror=alert(1)>}$$');
    expect(container.querySelector('img, script')).toBeNull();
    const invalid = render(<MarkdownContent content={'$$\\bad{<img src=x>}$$'} />);
    expect(invalid.container.querySelector('img')).toBeNull();
    expect(invalid.container.textContent).toContain('<img src=x>');
  });
});

describe('a formula already on screen', () => {
  it('is left in place when text arrives after it', async () => {
    const view = await typesetRender('Area \\(x^2\\) is', { incremental: true, live: true });
    const drawn = view.container.querySelector('.katex');
    expect(drawn).not.toBeNull();
    view.rerender(<MarkdownContent content={'Area \\(x^2\\) is large'} incremental live />);
    expect(view.container.textContent).toContain('is large');
    expect(view.container.querySelector('.katex')).toBe(drawn);
  });
});

describe('a streaming reply', () => {
  const REPLY = 'Energy:\n\n$$\nE = mc^2\n$$\n\nwhere \\(m\\) is mass and $5 is a price.\n\n\\[\n\\frac{1}{2}\n\\]\n';

  it('shows text until a formula closes, and ends the same as a finished reply', () => {
    const view = render(<MarkdownContent content="" incremental live />);
    for (let at = 1; at <= REPLY.length; at++) {
      const prefix = REPLY.slice(0, at);
      view.rerender(<MarkdownContent content={prefix} incremental live />);
      const done = (prefix.match(/\$\$\nE = mc\^2\n\$\$/) ? 1 : 0) + (prefix.includes('\\(m\\)') ? 1 : 0) + (prefix.includes('\\frac{1}{2}\n\\]') ? 1 : 0);
      expect(view.container.querySelectorAll('[data-math]').length, JSON.stringify(prefix)).toBe(done);
    }
    const streamed = view.container.innerHTML;
    view.unmount();
    expect(render(<MarkdownContent content={REPLY} />).container.innerHTML).toBe(streamed);
  });

  it('never cuts a formula in two while splitting blocks', () => {
    let view = startStream('');
    for (let at = 1; at <= REPLY.length; at++) view = advanceStream(view, REPLY.slice(0, at));
    for (const g of view.groups) expect((g.source.match(/\$\$/g)?.length ?? 0) % 2).toBe(0);
  });
});

describe('copy, find and read aloud', () => {
  beforeAll(() => { installChipCopy(); });

  it('copying a selection gives the formula as written', async () => {
    const { container } = await typesetRender('Area \\(\\pi r^2\\) here');
    const p = container.querySelector('p')!;
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    const all = document.createRange();
    all.selectNodeContents(p);
    sel.addRange(all);
    expect(selectionTextWithChipPaths(sel)).toBe('Area \\(\\pi r^2\\) here');

    // A selection wholly inside one formula, both as text and as rich text.
    const glyph = container.querySelector('.katex-html')!;
    const some = document.createRange();
    some.selectNodeContents(glyph);
    sel.removeAllRanges();
    sel.addRange(some);
    const got: Record<string, string> = {};
    const event = new Event('copy', { cancelable: true, bubbles: true }) as Event & { clipboardData: unknown };
    event.clipboardData = { setData: (type: string, value: string) => { got[type] = value; } };
    document.dispatchEvent(event);
    expect(got['text/plain']).toBe('\\(\\pi r^2\\)');
    expect(got['text/html']).toBe('\\(\\pi r^2\\)');
  });

  it('keeps the words after a display formula on their own line', async () => {
    const { container } = await typesetRender('$$x^2$$\n\nNext words');
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    const all = document.createRange();
    all.selectNodeContents(container);
    sel.addRange(all);
    expect(selectionTextWithChipPaths(sel)).toMatch(/^\$\$x\^2\$\$\n\n\s*Next words$/);
  });

  it('find counts only the words that are on screen', async () => {
    const md = 'alpha $$x = alpha$$ omega\n\n$$\nalpha = 1\n$$\n\nalpha';
    const { container } = await typesetRender(md);
    const index = new ChatMessageFindIndex();
    index.setRows([{ id: 'a', bodies: [md], markdown: true }]);
    expect(index.search('alpha')).toHaveLength(2);
    expect(resolveBodyRanges(container, 'alpha')).toHaveLength(2);
  });

  it('read aloud does not spell out a formula', async () => {
    const { container } = await typesetRender('The area \\(\\pi r^2\\) grows.\n\n$$x^2$$');
    const said = speakableFromElement(container);
    expect(said).toContain('The area formula grows.');
    expect(said).toContain(FORMULA_NOTE);
    expect(said).not.toContain('\\pi');
  });
});

describe('asking about, and searching, a message with a formula', () => {
  const askQuote = (target: HTMLElement) => {
    let quote = '';
    const got = (e: Event) => { quote = (e as CustomEvent<{ ref: { quote: string } }>).detail.ref.quote; };
    window.addEventListener('youcoded:compose-insert', got);
    const ask = buildContextMenu(target)!.find((m) => m.type === 'item' && m.id === 'ask');
    void (ask as { run: () => void }).run();
    window.removeEventListener('youcoded:compose-insert', got);
    return quote;
  };

  it('"Ask about this" quotes the formula as written, and the chip can still find it', async () => {
    const { container } = await typesetRender('Area \\(\\pi r^2\\) here');
    const chat = document.createElement('div');
    chat.className = 'chat-scroll';
    const bubble = document.createElement('div');
    bubble.className = 'assistant-bubble';
    document.body.appendChild(chat);
    chat.appendChild(bubble);
    bubble.appendChild(container);
    window.getSelection()!.removeAllRanges();

    const whole = askQuote(container.querySelector<HTMLElement>('p')!);
    expect(whole).toBe('Area \\(\\pi r^2\\) here');
    expect(findQuote(bubble, whole)).not.toBeNull();

    const all = document.createRange();
    all.selectNodeContents(container.querySelector<HTMLElement>('p')!);
    window.getSelection()!.addRange(all);
    expect(askQuote(container.querySelector<HTMLElement>('p')!)).toBe(whole);
    chat.remove();
  });

  it('a file\'s find bar does not count the typesetter\'s hidden copy', async () => {
    const { container } = await typesetRender('$$x^2$$\n\nx marks');
    expect(computeRanges(container, 'x')).toHaveLength(1);
  });
});
