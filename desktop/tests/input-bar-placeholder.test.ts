// The empty message box's hint stays on one line with "…" (styles/input-bar.css): wrapping beside the stop button made
// the box a line taller. A source-text guard because jsdom does no layout.
import { describe, it, expect } from 'vitest';
import path from 'path';
import { readSource } from './helpers/guard-scope';

const css = readSource(path.join(__dirname, '..', 'src', 'renderer', 'styles', 'input-bar.css'));
const globals = readSource(path.join(__dirname, '..', 'src', 'renderer', 'styles', 'globals.css'));

describe('message box hint', () => {
  it('does not wrap while the box is empty', () => {
    const rule = css.match(/\.input-bar-textarea:placeholder-shown\s*\{([^}]*)\}/);
    expect(rule, 'placeholder-shown rule missing').toBeTruthy();
    expect(rule![1]).toMatch(/white-space:\s*nowrap/);
    expect(rule![1]).toMatch(/text-overflow:\s*ellipsis/);
  });
  it('is loaded by the app stylesheet', () => {
    expect(globals).toMatch(/@import "\.\/input-bar\.css"/);
  });
});
