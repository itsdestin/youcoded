// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import MarkdownContent from './MarkdownContent';
import { OPEN_CHUNK_CHARS, OPEN_LIST_CHUNK_ITEMS } from './markdown-blocks';
import { SessionRefsEnabled } from './session-refs-context';
import { tokenDeltas } from '../../../tests/helpers/markdown-stream-corpus';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from '../../../tests/helpers/cpu-budget';

// Every source string handed to react-markdown, so the cost pins count real parse passes.
const markdownRenders = vi.hoisted(() => [] as string[]);
vi.mock('react-markdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-markdown')>();
  return {
    ...actual,
    default: (props: { children?: string }) => {
      markdownRenders.push(String(props.children ?? ''));
      return (actual.default as any)(props);
    },
  };
});
// Every character the streaming splitter hands to the markdown parser (see MarkdownContent.test.tsx).
const splitterParsed = vi.hoisted(() => ({ chars: 0 }));
vi.mock('remark-parse', async (importOriginal) => {
  const actual = await importOriginal<typeof import('remark-parse')>();
  return {
    default: function countingRemarkParse(this: any, ...args: any[]) {
      (actual.default as any).apply(this, args);
      const parse = this.parser;
      this.parser = (doc: string, file: unknown) => {
        splitterParsed.chars += doc.length;
        return parse(doc, file);
      };
    },
  };
});
afterEach(cleanup);

// The first words one at a time, then seven at a time: every kind of cut is still drawn, at a fraction of the
// redraws. Seven shares no factor with an item's length, so the cuts keep moving through the items.
const steps = (text: string): string[] => {
  const words = tokenDeltas(text);
  const out = words.slice(0, 40);
  for (let i = 40; i < words.length; i += 7) out.push(words.slice(i, i + 7).join(''));
  return out;
};

describe('MarkdownContent while a long list streams in', { timeout: CPU_BOUND_WALL_LIMIT_MS }, () => {
  budgetCpuPerTest();
  const Bubble = ({ md, incremental, live = incremental }: { md: string; incremental?: boolean; live?: boolean }) => (
    <SessionRefsEnabled.Provider value={true}>
      <MarkdownContent content={md} sessionId="s1" incremental={incremental} live={live} />
    </SessionRefsEnabled.Provider>
  );
  // The page as markup. Adjacent text nodes serialize as one run, which is how the browser shows them.
  const canonical = (root: Element) => root.innerHTML;
  const wholeHtml = (md: string) => {
    const r = render(<Bubble md={md} />);
    const html = canonical(r.container);
    r.unmount();
    return html;
  };
  const lines = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i)).join('\n');
  const streamCosts = (mountAt: string, base: string, deltas: string[]) => {
    const live = render(<Bubble md={mountAt} incremental />);
    let md = base;
    if (base !== mountAt) live.rerender(<Bubble md={md} incremental />);
    const costs: { md: string; work: number; drawn: string[] }[] = [];
    for (const d of deltas) {
      md += d;
      splitterParsed.chars = 0;
      markdownRenders.length = 0;
      live.rerender(<Bubble md={md} incremental />);
      costs.push({ md, work: splitterParsed.chars + markdownRenders.reduce((n, x) => n + x.length, 0), drawn: markdownRenders.slice() });
    }
    expect(canonical(live.container)).toBe(wholeHtml(md));
    live.unmount();
    return costs;
  };

  // A list with no blank line is ONE piece to the parser, so without chunking every word re-parses all of it.
  // Checked by counting the characters parsed per word, not by time.
  describe('one very long tight list that is still being typed', () => {
    const item = (i: number) => `- path ${i}: /home/user/project/src/module${i}/file${i}.ts and **bold** \`code\` [l](https://e.com/${i})`;
    const listMd = (n: number) => `Here are the files:\n\n${lines(n, item)}\n`;
    const perWordCost = (n: number) => {
      const deltas = tokenDeltas('- one more item with words\n- and another one\n- tail words');
      return streamCosts('Here', listMd(n), deltas).map((c) => c.drawn.reduce((t, x) => t + x.length, 0));
    };

    it('does work per word that does not grow with the list', () => {
      const short = perWordCost(200);
      const long = perWordCost(800);
      const itemLen = item(500).length + 1;
      // Never more than the live tail (under two chunks of items, plus the new ones).
      const bound = (2 * OPEN_LIST_CHUNK_ITEMS + 3) * itemLen;
      expect(Math.max(...short)).toBeLessThanOrEqual(bound);
      expect(Math.max(...long)).toBeLessThanOrEqual(bound);
      // A chunk closes on characters too, so where the two lengths leave the newest chunk differs by up to one chunk.
      expect(Math.max(...long)).toBeLessThanOrEqual(Math.max(...short) + OPEN_CHUNK_CHARS + 2 * itemLen);
    });

    it('draws the same page as the whole message after every word, from a short list to a long one', () => {
      const live = render(<Bubble md="Here" incremental />);
      // 25 + 25 items: past two chunk freezes (40+ items).
      let md = listMd(25);
      live.rerender(<Bubble md={md} incremental />);
      const whole = render(<></>);
      const deltas = steps(lines(25, (i) => item(i + 25)) + '\n- tail');
      deltas.forEach((d, i) => {
        md += d;
        live.rerender(<Bubble md={md} incremental />);
        if (i % 20 === 0 || i === deltas.length - 1) {
          whole.rerender(<Bubble key={i} md={md} />);
          expect(canonical(live.container), `after word ${i}`).toBe(canonical(whole.container));
        }
      });
      whole.unmount();
      live.unmount();
    });

    it('keeps numbering (start=) and the same list element across chunks of a numbered list', () => {
      const num = (i: number) => `${i + 7}. step ${i} with \`code\``;
      const md0 = `Steps:\n\n${lines(45, num)}\n`;
      const live = render(<Bubble md="Steps:" incremental />);
      live.rerender(<Bubble md={md0} incremental />);
      const ol = live.container.querySelector('ol')!;
      let md = md0;
      const whole = render(<></>);
      for (const d of steps(lines(60, (i) => num(i + 45)) + '\n')) {
        md += d;
        live.rerender(<Bubble md={md} incremental />);
      }
      expect(live.container.querySelector('ol')).toBe(ol);
      expect(ol.getAttribute('start')).toBe('7');
      expect(ol.querySelectorAll(':scope > li')).toHaveLength(105);
      whole.rerender(<Bubble md={md} />);
      expect(canonical(live.container)).toBe(canonical(whole.container));
      whole.unmount();
      live.unmount();
    });

    it('draws nested items, lazy lines and a still-growing item like the whole message', () => {
      const rows = (i: number) => (i % 9 === 3 ? `- parent ${i}\n  - child a ${i}\n  - child b ${i}\n    deeper text` : i % 9 === 5 ? `- wrapped ${i}\nlazy continuation ${i}` : item(i));
      const md0 = `Intro\n\n${lines(60, rows)}\n`;
      const live = render(<Bubble md="Intro" incremental />);
      live.rerender(<Bubble md={md0} incremental />);
      let md = md0;
      const deltas = steps(lines(14, (i) => rows(i + 60)) + '\n- last item still being typed');
      deltas.forEach((d, i) => {
        md += d;
        live.rerender(<Bubble md={md} incremental />);
        if (i % 12 === 0 || i === deltas.length - 1) expect(canonical(live.container)).toBe(wholeHtml(md));
      });
      live.unmount();
    });

    // Things that change how the items above are drawn must fall back to the whole list.
    for (const [name, tail] of [
      ['a blank line makes the list loose', '\n- loose item\n\n- another'],
      ['another bullet character starts a second list', '* star item\n* star two'],
      ['a task item adds a class to the list', '- [ ] a task\n- [x] done'],
      ['a paragraph after a blank line ends the list', '\nClosing words.'],
    ] as const) {
      it(`draws the same page as the whole message when ${name}`, () => {
        const live = render(<Bubble md="Here" incremental />);
        let md = listMd(70);
        live.rerender(<Bubble md={md} incremental />);
        for (const d of tokenDeltas(tail)) {
          md += d;
          live.rerender(<Bubble md={md} incremental />);
          expect(canonical(live.container), `after ${JSON.stringify(d)}`).toBe(wholeHtml(md));
        }
        live.unmount();
      });
    }

    // The cases above end while the odd line is still in the live tail; here it is old enough to be finished.
    for (const [name, odd] of [
      ['another bullet character', '* star item\n'],
      ['a task item', '- [ ] a task\n'],
    ] as const) {
      it(`draws the same page as the whole message with ${name} far above the end`, () => {
        const live = render(<Bubble md="Here" incremental />);
        const start = listMd(10);
        live.rerender(<Bubble md={start} incremental />);
        live.rerender(<Bubble md={start + odd} incremental />);
        const full = start + odd + lines(60, (i) => item(i + 10)) + '\n';
        live.rerender(<Bubble md={full} incremental />);
        expect(canonical(live.container)).toBe(wholeHtml(full));
        live.unmount();
      });
    }

    // A bubble that MOUNTS part-way through a reply (renderer busy, hidden chat) draws what it was given as
    // one group with the reply's first paragraphs in front of the list.
    it('stays bounded and equal to the whole message when the bubble mounts in the middle of the list', () => {
      const mount = `Here are the files:\n\nA second paragraph.\n\n${lines(70, item)}\n`;
      const live = render(<Bubble md={mount} incremental />);
      const ul = () => live.container.querySelector('ul');
      let md = mount;
      const costs: number[] = [];
      const whole = render(<></>);
      // 70 items + 30: still mid-list, past one freeze.
      const more = steps(lines(30, (i) => item(i + 70)) + '\n');
      more.forEach((d, i) => {
        md += d;
        markdownRenders.length = 0;
        splitterParsed.chars = 0;
        live.rerender(<Bubble md={md} incremental />);
        costs.push(markdownRenders.reduce((n, x) => n + x.length, 0));
        if (i === 0) costs.length = 0; // the update that first splits the message may parse it once
        if (i % 60 === 0 || i === more.length - 1) {
          whole.rerender(<Bubble key={i} md={md} />);
          expect(canonical(live.container), `after word ${i}`).toBe(canonical(whole.container));
        }
      });
      const itemLen = item(300).length + 1;
      expect(Math.max(...costs.slice(1))).toBeLessThanOrEqual((2 * OPEN_LIST_CHUNK_ITEMS + 3) * itemLen + 100);
      expect(ul()).not.toBeNull();
      whole.unmount();
      live.unmount();
    });

    // Things in FRONT of the list that change how its items read.
    describe('text in front of the list that changes how items are drawn', () => {
      const refItem = (i: number, ref: string) => `- see ${ref} ${i}`;
      const same = (before: string, list: string, streamed = false) => {
        const full = before + list;
        const live = render(<Bubble md="Hi" incremental />);
        if (streamed) {
          let md = '';
          for (const d of steps(full)) { md += d; live.rerender(<Bubble md={md} incremental />); }
        } else {
          live.rerender(<Bubble md={full} incremental />);
        }
        expect(canonical(live.container)).toBe(wholeHtml(full));
        const lis = live.container.querySelectorAll('li').length;
        live.unmount();
        return lis;
      };

      it('keeps link definitions that sit in the same group as the list (bubble mounted mid-reply)', () => {
        const list = lines(70, (i) => refItem(i, '[foo]')) + '\n';
        expect(same('[foo]: http://x.com\n\nHi\n\n', list)).toBe(70);
        const live = render(<Bubble md={'Hi'} incremental />);
        live.rerender(<Bubble md={'[foo]: http://x.com\n\nHi\n\n' + list} incremental />);
        expect(live.container.querySelectorAll('a[href="http://x.com"]').length).toBe(70);
        live.unmount();
      });

      it('keeps footnote references when the footnote is defined before the list', () => {
        const list = lines(70, (i) => refItem(i, '[^1]').replace('see [^1]', 'see[^1]')) + '\n';
        same('Hi[^1]\n\n[^1]: note\n\n', list, true);
      });

      for (const [name, before] of [
        ['an open <pre> block', '<pre>\n\n'],
        ['an open HTML comment', '<!-- c\n\n'],
        ['a ~~~ line inside a backtick fence', '```\n~~~\n\nfoo\n\n'],
      ] as const) {
        it(`never loses finished items when the text before the list is ${name}`, () => {
          const list = lines(70, item) + '\n';
          same(before, list);
          same(before, list, true);
        });
      }

      it('treats a line ending that changes part-way through the stream like the whole message', () => {
        const live = render(<Bubble md="Hi" incremental />);
        let md = `Hi\n\n${lines(60, item)}\n`;
        live.rerender(<Bubble md={md} incremental />);
        for (const tail of ['\r\n- crlf one\r\n- crlf two\r\n', '- bare cr\r- another\r']) {
          md += tail;
          live.rerender(<Bubble md={md} incremental />);
          expect(canonical(live.container)).toBe(wholeHtml(md));
        }
        live.unmount();
      });
    });

    it('draws a finished or stopped reply as ONE list, without drawing its finished items again', () => {
      const md = listMd(120);
      const live = render(<Bubble md="Here" incremental />);
      live.rerender(<Bubble md={md} incremental />);
      expect(markdownRenders.some((x) => x.startsWith('- path 0:') && !x.includes('path 119'))).toBe(true); // it was chunked
      markdownRenders.length = 0;
      live.rerender(<Bubble md={md} incremental live={false} />);
      // The turn's end keeps the chunks: drawing the list again would replace every element (and drop a selection).
      expect(markdownRenders.some((x) => x.includes('path 0:'))).toBe(false);
      const whole = render(<MarkdownContent content={md} sessionId="s1" />);
      expect(canonical(live.container)).toBe(canonical(whole.container));
      whole.unmount();
      live.unmount();
    });
  });
});
