/**
 * Which text in a markdown message is maths: `$$…$$`, `\[…\]` and `\(…\)`. One `$` never is, so prices stay prices.
 *
 * WHY our own parser extension and not remark-math: it has no `\[ \]` / `\( \)`, and it reads an unclosed `$$` line as
 * a formula running to the END of the message, so a half-streamed reply turned into one broken formula. Here:
 *  - nothing is maths until it is closed, so a half-typed formula reads as text;
 *  - a formula never crosses a blank line (LaTeX forbids it too), so markdown-blocks.ts may still cut there;
 *  - code spans and code blocks are claimed by the parser first, so they are untouched.
 *
 * No KaTeX here: this file is part of the app's startup code, the typesetter is loaded on demand (MathFormula.tsx).
 */

/** Longest formula looked for: stops a paragraph full of unclosed `$$` being scanned end to end each time. */
export const MATH_MAX_CHARS = 4000;

// micromark character codes. Below -2 is a line ending; -2 and -1 are tab stops.
const DOLLAR = 36, BACKSLASH = 92, PAREN_OPEN = 40, PAREN_CLOSE = 41, BRACKET_OPEN = 91, BRACKET_CLOSE = 93, SPACE = 32;
type Code = number | null;
const isEol = (code: Code) => code !== null && code < -2;
const isBlank = (code: Code) => code === SPACE || code === -2 || code === -1;

// Only the parts of micromark's tokenizer types used here (micromark-util-types is not a direct dependency).
type State = (code: Code) => State | undefined;
interface Effects { enter(type: string): unknown; exit(type: string): unknown; consume(code: Code): void }
interface Context {
  previous: Code;
  events: [string, { type: string }][];
  parser: { lazy: Record<number, boolean> };
  now(): { line: number };
  sliceSerialize(token: unknown): string;
}

/**
 * Is a closed pair of delimiters really a formula? `source` includes them.
 * WHY: "$$ and bars are $$" is prose about prices, and `\[1\]` is how converted documents write "[1]".
 */
function isMaths(source: string): boolean {
  const open = source.slice(0, 2);
  const inner = source.slice(2, source.lastIndexOf(open === '$$' ? '$$' : open === '\\[' ? '\\]' : '\\)'));
  if (!inner.trim()) return false;
  if (open === '\\(') return true;
  const texLike = /[\\^_={}]/.test(inner);
  const operator = /[<>+|]|\s[-*/]\s/.test(inner);
  const lines = /[\r\n]/.test(inner);
  if (open === '\\[') return lines || texLike || operator || (/^\s/.test(inner) && /\s$/.test(inner));
  // `$$` is also a price tier, so two in one paragraph must look like a formula.
  if (texLike) return true;
  // Over several lines: only with each `$$` on a line of its own.
  if (lines) return /^[ \t]*[\r\n]/.test(inner) && /[\r\n][ \t>]*$/.test(inner);
  // Text between two prices: "($$) and tacos ($$)", "$$, or $$".
  if (/^\s*[),.;:!?\]]|[(\[]\s*$/.test(inner) || !/[\p{L}\p{N}]/u.test(inner)) return false;
  return operator || !/^\s|\s$/.test(inner) || !/\s/.test(inner.trim());
}

/** Reads the two-character opener and reports what closes it, or calls nok. */
function opener(effects: Effects, nok: State, brackets: number[], then: (close: number) => State): State {
  return (first) => {
    effects.consume(first);
    return (second) => {
      if (first === DOLLAR) {
        if (second !== DOLLAR) return nok(second);
        effects.consume(second);
        // `$$$` is a price tier, not a formula.
        return (next) => (next === DOLLAR ? nok(next) : then(DOLLAR)(next));
      }
      if (second === null || !brackets.includes(second)) return nok(second);
      effects.consume(second);
      return then(second === PAREN_OPEN ? PAREN_CLOSE : BRACKET_CLOSE);
    };
  };
}

/** A formula inside a line of prose. */
function tokenizeText(this: Context, effects: Effects, ok: State, nok: State): State {
  const self = this;
  let close = 0;
  let size = 0;
  let token: unknown;
  return (code) => {
    token = effects.enter('ycMathText');
    effects.enter('ycMathData');
    return opener(effects, nok, [PAREN_OPEN, BRACKET_OPEN], (c) => { close = c; return inside; })(code);
  };
  function inside(code: Code): State | undefined {
    if (code === null || ++size > MATH_MAX_CHARS) return nok(code);
    if (isEol(code)) {
      effects.exit('ycMathData');
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      effects.enter('ycMathData');
      return inside;
    }
    effects.consume(code);
    if (close === DOLLAR && code === DOLLAR) return secondDollar;
    return code === BACKSLASH ? afterBackslash : inside;
  }
  // A lone `$` inside is not TeX: this is prose with prices in it.
  function secondDollar(code: Code): State | undefined {
    if (code !== DOLLAR) return nok(code);
    effects.consume(code);
    // `$$5 and $$10`: a closer is never glued to a number or a third `$`.
    return (next) => (next === DOLLAR || (next !== null && next >= 48 && next <= 57) ? nok(next) : done(next));
  }
  // `\)` / `\]` closes; any other pair (`\\`, `\$`, `\{`) is consumed together.
  function afterBackslash(code: Code): State | undefined {
    if (code === null || isEol(code)) return inside(code);
    effects.consume(code);
    return close !== DOLLAR && code === close ? done : inside;
  }
  function done(code: Code): State | undefined {
    effects.exit('ycMathData');
    effects.exit('ycMathText');
    return isMaths(self.sliceSerialize(token)) ? ok(code) : nok(code);
  }
}

// The lines of the document being parsed (set by the remark plugin below; micromark is synchronous).
let lines: string[] = [];

/**
 * Is there a closer on a later line, before the next blank one?
 * WHY look ahead: a `concrete` block stops the parser opening lists and quotes on the lines it reads, and it cannot
 * take that back on giving up. An unclosed `$$` line would have flattened the list typed right under it.
 */
function closerAhead(line: number, close: number): boolean {
  const end = close === DOLLAR ? /\$\$[ \t]*$/ : /\\\][ \t]*$/;
  for (let i = line; i < lines.length && !/^[ \t>]*$/.test(lines[i]); i++) if (end.test(lines[i])) return true;
  return false;
}

/**
 * A formula on its own lines (`$$` or `\[` starts the line, the closer ends one): the big centred kind.
 * WHY a block of its own: inside a paragraph, a formula line starting "+" or "=" would become a list or a heading.
 */
function tokenizeFlow(this: Context, effects: Effects, ok: State, nok: State): State {
  const self = this;
  let close = 0;
  let size = 0;
  let token: unknown;
  let blankLine = false;
  let firstLine = true;
  return (code) => {
    token = effects.enter('ycMathFlow');
    effects.enter('ycMathData');
    return opener(effects, nok, [BRACKET_OPEN], (c) => { close = c; return inside; })(code);
  };
  function inside(code: Code): State | undefined {
    if (code === null || ++size > MATH_MAX_CHARS) return nok(code);
    if (isEol(code)) {
      if (blankLine || (firstLine && !closerAhead(self.now().line, close))) return nok(code);
      firstLine = false;
      effects.exit('ycMathData');
      effects.enter('lineEnding');
      effects.consume(code);
      effects.exit('lineEnding');
      return lineStart;
    }
    if (!isBlank(code)) blankLine = false;
    effects.consume(code);
    if (close === DOLLAR && code === DOLLAR) return secondDollar;
    return code === BACKSLASH ? afterBackslash : inside;
  }
  function lineStart(code: Code): State | undefined {
    // A line that left the list or quote this formula started in ends the search.
    if (code === null || self.parser.lazy[self.now().line]) return nok(code);
    blankLine = true;
    effects.enter('ycMathData');
    return inside(code);
  }
  function secondDollar(code: Code): State | undefined {
    if (code !== DOLLAR) return nok(code);
    effects.consume(code);
    return afterClose;
  }
  function afterBackslash(code: Code): State | undefined {
    if (code === null || isEol(code)) return inside(code);
    effects.consume(code);
    return close !== DOLLAR && code === close ? afterClose : inside;
  }
  // Words after the closer make it a sentence that starts with a formula: the text rule takes it.
  function afterClose(code: Code): State | undefined {
    if (isBlank(code)) {
      effects.consume(code);
      return afterClose;
    }
    if (code !== null && !isEol(code)) return nok(code);
    effects.exit('ycMathData');
    effects.exit('ycMathFlow');
    return isMaths(self.sliceSerialize(token)) ? ok(code) : nok(code);
  }
}

function previousDollar(this: Context, code: Code): boolean {
  return code !== DOLLAR || this.events[this.events.length - 1]?.[1].type === 'characterEscape';
}

const textDollar = { name: 'ycMathText', tokenize: tokenizeText, previous: previousDollar };
const textBackslash = { name: 'ycMathText', tokenize: tokenizeText };
// concrete: a formula line starting "-" or ">" must not open a list or quote inside it.
const flow = { name: 'ycMathFlow', tokenize: tokenizeFlow, concrete: true };
const micromarkMath = {
  text: { [DOLLAR]: textDollar, [BACKSLASH]: textBackslash },
  flow: { [DOLLAR]: flow, [BACKSLASH]: flow },
};

/** The mdast node: `source` as written (delimiters included), for copying. */
interface MathNode { type: 'ycMath'; data: { hName: 'math-tex'; hProperties: { dataSource: string; dataDisplay?: 'true' }; hChildren: [] } }
interface CompileContext {
  stack: unknown[];
  enter(node: unknown, token: unknown): void;
  exit(token: unknown): void;
  sliceSerialize(token: unknown): string;
}
function enterMath(this: CompileContext, token: unknown) {
  this.enter({ type: 'ycMath', data: { hName: 'math-tex', hProperties: { dataSource: '' }, hChildren: [] } }, token);
}
function exitWith(display: boolean) {
  return function (this: CompileContext, token: unknown) {
    const node = this.stack[this.stack.length - 1] as MathNode;
    node.data.hProperties = { dataSource: this.sliceSerialize(token).trim(), ...(display ? { dataDisplay: 'true' as const } : {}) };
    this.exit(token);
  };
}
const fromMarkdownMath = {
  enter: { ycMathText: enterMath, ycMathFlow: enterMath },
  exit: { ycMathText: exitWith(false), ycMathFlow: exitWith(true) },
};

/** remark plugin: every parser that must agree on where a formula is uses this one. */
export function remarkMathSpans(this: unknown): undefined {
  const processor = this as {
    data(): { micromarkExtensions?: unknown[]; fromMarkdownExtensions?: unknown[] };
    parser?: (document: string, file: unknown) => unknown;
  };
  const data = processor.data();
  (data.micromarkExtensions ||= []).push(micromarkMath);
  (data.fromMarkdownExtensions ||= []).push(fromMarkdownMath);
  // Runs after remark-parse, which set `parser`: note the lines first, for closerAhead.
  const parse = processor.parser;
  if (parse) {
    processor.parser = (document, file) => {
      const text = String(document);
      lines = text.includes('$$') || text.includes('\\[') ? text.split(/\r\n|\r|\n/) : [];
      return parse(document, file);
    };
  }
}
