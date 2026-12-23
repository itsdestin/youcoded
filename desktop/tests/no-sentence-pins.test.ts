import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { describe, it, expect } from 'vitest';

// No test pins the wording or the looks of what the app shows a person (Destin, 2026-11-01: "we should
// literally never pin exact wording. waste of code/effort"; 2026-12-13: wording AND styling, every form).
// Rewording a message or restyling a control must not break a test. Wording and looks are judged by his eye on
// before/after screenshots; a test checks what HAPPENED — find the element by role, label or test id, then assert
// the outcome (it exists, it is disabled, the right call was made, the detail the test fed in is on screen).
//
// What counts (each only when the pinned text/class is NOT supplied by the test itself):
//   1. A text lookup (`getByText`, `findByText`, `queryByText`, `…AllByText`, `…ByLabelText`, `toHaveTextContent`)
//      given a literal sentence of 6+ words, or a regex whose literal phrase is 5+ words.
//   2. A check of rendered text — `…textContent` / `innerText` / `innerHTML` / `.text()` with `toContain`/`toMatch`/
//      `toBe`/`toEqual` — against a literal or regex phrase of 5+ words.
//   3. A visual class pinned on rendered output: `toHaveClass`, `.className`/`classList.contains` checks, using a
//      colour/spacing/size/typography/layout utility (`bg-accent`, `px-4`, `rounded-full`, `truncate`, `hover:…`).
//      Component-owned state hooks (`in-view`, `stop-live`) are not looks and stay allowed.
//   4. `toHaveStyle`, or a `.style.<prop>` / `getComputedStyle(…).<prop>` check, of a visual property (colour,
//      background, font, padding, margin, border, shadow, filter). Measured position/size/transform/visibility/
//      opacity (a show/hide toggle) are layout behaviour and stay allowed.
//   5. A message a function or field hands back (`.text`, `.message`, `…Notice(…)`, `describe…(…)`) compared whole with
//      `toBe`/`toEqual` to a literal sentence of 5+ words. Check which case was chosen and the key value in it instead.
// Narrow exception for class/style checks only: a class that is a MECHANISM, not a look — a stylesheet selector
// that needs it (`.in-view .bg-inset`) or the only handle jsdom gives on layout. Mark the assertion line (or the
// line above) with `// styling-hook: <why this class is not a look>`; the reason is required. Every use is
// reviewed by hand and listed in the track report.
// Allowed in all four: a literal the same file also writes outside the assertion — the test supplied it (a prop, a
// fixture, a mocked reply, a class handed to a merge helper) and is checking it passes through, which is behaviour.
//
// Why a test and not an ast-grep rule: "the literal also appears outside the assertion" is a whole-file
// comparison a single-node pattern cannot express (test-suite-hygiene.md → "A guard you did not break").
const DESKTOP = join(__dirname, '..');

const TEXT_LOOKUP = '(?:(?:get|find|query)(?:All)?By(?:Text|LabelText)|toHaveTextContent)';
const STR = `(['"\`])((?:(?!\\1)[^\\\\\\n]|\\\\.)+?)\\1`;
const REGEX_LIT = '\\/((?:\\\\\\/|\\[[^\\]\\n]*\\]|[^\\/\\n\\[])+)\\/([a-z]*)';
const LOOKUP_STR = new RegExp(`${TEXT_LOOKUP}\\(\\s*${STR}`, 'g');
const LOOKUP_RE = new RegExp(`${TEXT_LOOKUP}\\(\\s*${REGEX_LIT}`, 'g');
const SHOWN = `(?:textContent|innerText|innerHTML|\\.text\\(\\))[^\\n]*?\\)\\s*\\.(?:not\\.)?(?:toContain|toMatch|toBe|toEqual)\\(\\s*`;
const SHOWN_STR = new RegExp(`${SHOWN}${STR}`, 'g');
const SHOWN_RE = new RegExp(`${SHOWN}${REGEX_LIT}`, 'g');
// A message a function or field hands back, compared whole: `expect(describeAsk(x)).toBe('Wants to run: rm x')`.
// Shape 5. Only where the thing compared is plainly MESSAGE-shaped (a field or function named for copy), and only
// prose of 5+ words: a title derived from the user's own text, a parsed description or a file's contents is data a
// test may compare whole. Names that do not say "message" are a known gap, not a licence.
const COPY_NAME = '(?:text|message|msg|note|notice|error|failed|unavailable|reason|label|heading|toolResult|\\w*(?:Label|Notice|Message|Problem|Copy|Text|Note|Error|Reason|Ask|Describe\\w*)\\w*|describe\\w*)';
const SENTENCE_EQ = new RegExp(`expect\\([^\\n]*?\\b${COPY_NAME}\\b[^\\n]*?\\)\\s*\\.(?:toBe|toEqual|toStrictEqual)\\(\\s*${STR}\\s*\\)`, 'g');
// Prose, not data: starts like a sentence, no code/path/markup characters.
const PROSE = /^[A-Z][A-Za-z0-9'’,.:;!?…—·\- ]*[A-Za-z0-9.!?…)]$/;
const CLASS_CALL = /(?:toHaveClass\(([^)\n]*)\)|className[^\n]*?\)\s*\.(?:not\.)?(?:toContain|toMatch|toBe|toEqual)\(([^)\n]*)\)|classList\.contains\(([^)\n]*)\))/g;
// A class list checked as an array or merged string (`expect(tokens(…)).toContain('bg-accent')`).
const CLASS_TOKEN = /expect\((?:t|tokens\([^\n]*?\)|\w*[cC]lass(?:es|List|Name)?\w*)\)\s*\.(?:not\.)?toContain\(\s*(['"`])([\w:\[\]>\/.-]+-[\w:\[\]>\/.-]+)\1\s*\)/g;
const STYLE_CALL = /(?:toHaveStyle\(([^\n]*)\)|\.style\.(?:color|background\w*|font\w*|padding\w*|margin\w*|border\w*|boxShadow|filter|backdropFilter|lineHeight|letterSpacing|textShadow|textDecoration)\b[^\n]*?\)\s*\.(?:not\.)?to\w+\(([^)\n]*)\)|getComputedStyle\([^\n]*?\)\.(?:color|background\w*|font\w*|padding\w*|margin\w*|border\w*|boxShadow|filter|backdropFilter|lineHeight|letterSpacing|textShadow)\b[^\n]*?\)\s*\.(?:not\.)?to\w+\(([^)\n]*)\))/g;

// A Tailwind-style utility that decides how something LOOKS (colour, spacing, size, type, layout), with any
// `hover:` / `sm:` / `has-[…]:` prefix.
const VISUAL_CLASS = /^(?:[\w-]+(?:\[[^\]]*\])?:)*!?-?(?:bg|text|border|ring|shadow|rounded|opacity|font|leading|tracking|p[xytblr]?|m[xytblr]?|w|h|size|min-[wh]|max-[wh]|gap|space-[xy]|flex|inline-flex|inline|block|hidden|grid|truncate|shrink|grow|basis|overflow(?:-[xy])?|translate(?:-[xy])?|scale|rotate|cursor|z|top|left|right|bottom|inset|items|justify|self|underline|italic|uppercase|blur|backdrop|transition|duration|animate|touch|select|resize|object|whitespace|break|line-clamp|fill|stroke|divide|outline)(?:$|[-/[\d.])/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === 'node_modules' || name === 'fixtures' || name === 'personal-pages' || name === 'no-sentence-pins.test.ts') return [];
    if (statSync(full).isDirectory()) return walk(full);
    return /\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

const wordsOf = (phrase: string) => phrase.split(/[^A-Za-z0-9’']+/).filter(Boolean);
const STRING_SENTENCE = /^[A-Z][a-z']*(?: [\w',.—-]+){5,}[.!?]?$/;
/** Plain words of a regex branch: escapes and wildcards become gaps. */
const regexWords = (branch: string) => wordsOf(branch.replace(/\\[sSdDwWbB]\+?/g, ' ').replace(/\\(.)/g, '$1').replace(/\[[^\]]*\]|[.*+?()|^${}]/g, ' '));
/** Top-level alternatives of a regex source (`a|b|c`), each judged alone. */
const branches = (source: string) => (source.includes('|') && !/[()]/.test(source) ? source.split('|') : [source]);

const MATCHERS = [SENTENCE_EQ, LOOKUP_STR, LOOKUP_RE, SHOWN_STR, SHOWN_RE, CLASS_CALL, CLASS_TOKEN, STYLE_CALL];

/** What a file's pins are, excluding anything the file also writes outside its assertions. */
function pins(source: string): string[] {
  // Lines marked `// styling-hook: <reason>` (and the line below the marker) are exempt from the class/style checks.
  const lines = source.split('\n');
  const hooked = new Set<number>();
  lines.forEach((l, i) => { if (/\/\/ styling-hook: \S.{10,}/.test(l)) { hooked.add(i); hooked.add(i + 1); } });
  const src = lines.map((l, i) => (hooked.has(i) ? l.replace(CLASS_CALL, 'X').replace(CLASS_TOKEN, 'X').replace(STYLE_CALL, 'X') : l)).join('\n');
  // The file with every assertion removed: whatever literal survives was written by the test as input.
  let rest = src;
  for (const re of MATCHERS) rest = rest.replace(re, '');
  // Comments do not count as the test supplying a value (a WHY comment quoting the pinned phrase is not a fixture).
  rest = rest.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  rest = rest.replace(/\*\*|__|`/g, '');
  const found: string[] = [];
  const suppliedText = (t: string) => rest.includes(t);
  const suppliedRe = (b: string) => { try { return new RegExp(b, 'is').test(rest); } catch { return false; } };

  for (const m of src.matchAll(LOOKUP_STR)) if (STRING_SENTENCE.test(m[2]) && !suppliedText(m[2])) found.push(m[2]);
  for (const m of src.matchAll(SHOWN_STR)) if (wordsOf(m[2]).length >= 5 && !suppliedText(m[2])) found.push(m[2]);
  for (const m of src.matchAll(SENTENCE_EQ)) if (PROSE.test(m[2]) && wordsOf(m[2]).length >= 5 && !suppliedText(m[2])) found.push(m[2]);
  for (const re of [LOOKUP_RE, SHOWN_RE]) {
    for (const m of src.matchAll(re)) {
      for (const b of branches(m[1])) if (regexWords(b).length >= 5 && !suppliedRe(b)) found.push(`/${b}/`);
    }
  }
  for (const m of src.matchAll(CLASS_CALL)) {
    const arg = m[1] ?? m[2] ?? m[3] ?? '';
    // A class argument is a quoted string (`'a b'`) or a regex literal (`/cursor-pointer/`).
    const literals = /^\s*\//.test(arg) ? [arg.replace(/^\s*\/|\/[a-z]*\s*$/g, '')] : [...arg.matchAll(/['"`]([^'"`]+)['"`]/g)].map((l) => l[1]);
    for (const lit of literals) {
      for (const token of lit.split(/\s+/)) {
        if (VISUAL_CLASS.test(token) && !rest.includes(token)) found.push(`class ${token}`);
      }
    }
  }
  for (const m of src.matchAll(CLASS_TOKEN)) {
    if (VISUAL_CLASS.test(m[2]) && !rest.includes(m[2])) found.push(`class ${m[2]}`);
  }
  for (const m of src.matchAll(STYLE_CALL)) {
    const arg = m[1] ?? m[2] ?? m[3] ?? '';
    if (!/\$\{|\(\)/.test(arg) && !suppliedText(arg.replace(/^['"`]|['"`]$/g, ''))) found.push(`style ${m[0].slice(0, 70)}`);
  }
  return found;
}

describe('no test pins the wording or looks of what the app shows', () => {
  it('catches each form of pin and allows what the test supplied itself', () => {
    // Self-test: this guard must see every shape it exists for (test-suite-hygiene.md → "A guard you did not break").
    expect(pins("expect(screen.getByText('You have not set up any model providers.')).toBeTruthy();"))
      .toEqual(['You have not set up any model providers.']);
    expect(pins("await screen.findByText(/Answer it there, or dismiss this card/);")).toEqual(['/Answer it there, or dismiss this card/']);
    expect(pins("expect(container.textContent).toContain('Your sign-in has expired again.');")).toEqual(['Your sign-in has expired again.']);
    expect(pins("expect(alert.textContent).toMatch(/menu changed before that went through/);")).toEqual(['/menu changed before that went through/']);
    expect(pins("expect(btn).toHaveClass('bg-green-400/60');")).toEqual(['class bg-green-400/60']);
    expect(pins("expect(row.className).not.toMatch(/cursor-pointer/);")).toEqual(['class cursor-pointer']);
    expect(pins("expect(el).toHaveStyle({ color: 'red' });")).toHaveLength(1);
    expect(pins("expect(el.style.backgroundColor).toBe('red');")).toHaveLength(1);
    // Shape 5: a message a function or field hands back, compared whole. Data a test compares whole stays allowed.
    expect(pins("expect(describeAsk(x)).toBe('Wants to run: rm x now');")).toEqual(['Wants to run: rm x now']);
    expect(pins("expect(notice.text).toEqual(\"Can't tell if Stop went through. Press it again.\");")).toEqual(["Can't tell if Stop went through. Press it again."]);
    expect(pins("expect(basicNameFrom(input)).toBe('What is the secret word in the…');")).toEqual([]); // not named for copy: a derived name is data
    expect(pins("expect(r.text).toBe('Sent 1 file.');")).toEqual([]); // under five words
    expect(pins("const said = 'Sent two files to the user today.';\nexpect(r.text).toBe('Sent two files to the user today.');")).toEqual([]); // the test supplied it
    // A marked mechanism is allowed (with a real reason); an unmarked or reason-less one is not.
    expect(pins("// styling-hook: a stylesheet selector (.in-view .bg-inset) needs this class\nexpect(el).toHaveClass('bg-inset');")).toEqual([]);
    expect(pins("// styling-hook: ok\nexpect(el).toHaveClass('bg-inset');")).toEqual(['class bg-inset']);
    // Allowed: supplied by the test, a short key word, a state hook, a measured position.
    expect(pins("const msg = 'Please sign in to your library account.';\nrender(<Card text={msg} />);\nscreen.getByText('Please sign in to your library account.');")).toEqual([]);
    expect(pins("const err = new Error('the mirror is down right now friend');\nscreen.findByText(/the mirror is down right now friend/);")).toEqual([]);
    expect(pins("screen.getByText('Save'); expect(el.textContent).toMatch(/saved/i); expect(el).toHaveClass('in-view'); expect(el.style.left).toBe('8px');")).toEqual([]);
    expect(pins("merge('px-4', 'px-8');\nexpect(merge('px-4', 'px-8')).toContain('px-8'); expect(x.className).toContain('px-8');")).toEqual([]);
  });

  it('holds every test file to zero', () => {
    const hits: string[] = [];
    for (const dir of ['tests', 'src']) {
      for (const file of walk(join(DESKTOP, dir))) {
        for (const s of pins(readFileSync(file, 'utf8').replace(/\r\n/g, '\n'))) hits.push(`${relative(DESKTOP, file)}: ${s}`);
      }
    }
    expect(hits, 'Find it by role, label or test id and check what happened — not the sentence or the class.').toEqual([]);
  });
});
