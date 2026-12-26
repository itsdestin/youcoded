// @vitest-environment jsdom
// CsvView caps columns at 100, like XlsxView. It has no save path, so clipping loses no data.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { CsvView } from '../src/renderer/components/artifact-views/CsvView';
import { largeSheetNote } from '../src/renderer/components/artifact-views/sheet-theme';
import type { ArtifactViewProps } from '../src/renderer/components/artifact-views/types';

afterEach(cleanup);

function baseProps(content: string): ArtifactViewProps {
  return {
    path: 'big.csv',
    content,
    absolutePath: '/tmp/big.csv',
    isEditable: false,
  };
}

// header + one data row, `cols` columns wide.
function makeCsv(cols: number): string {
  const header = Array.from({ length: cols }, (_, i) => `c${i + 1}`).join(',');
  const row = Array.from({ length: cols }, (_, i) => `${i + 1}`).join(',');
  return `${header}\n${row}`;
}

describe('CsvView — column cap', () => {
  it('renders at most 100 columns for a 300-column CSV', () => {
    const { container } = render(<CsvView {...baseProps(makeCsv(300))} />);
    // <colgroup> has one gutter <col> (row-number column) plus one per
    // rendered data column.
    const dataCols = container.querySelectorAll('colgroup col').length - 1;
    expect(dataCols).toBe(100);
  });

  it('a CSV too wide but short shows a note naming only the column cap', () => {
    const csv = Array.from({ length: 10 }, (_, r) => Array.from({ length: 300 }, (_, c) => `${r}-${c}`).join(',')).join('\n');
    const { getByText } = render(<CsvView {...baseProps(csv)} />);
    const note = getByText(/showing the first/).textContent!;
    expect(note).toMatch(/\b100\b/);
    expect(note).toMatch(/columns/);
    expect(note).not.toMatch(/rows/);
  });

  // The tall cases check the wording function: drawing thousands of rows in jsdom takes 30s+.
  it('a sheet too tall but narrow says only that rows were cut', () => {
    const note = largeSheetNote(true, false, 2000, 100);
    expect(note).toMatch(/2,000/);
    expect(note).toMatch(/rows/);
    expect(note).not.toMatch(/columns/);
  });

  it('a sheet too tall AND too wide names both caps', () => {
    const note = largeSheetNote(true, true, 2000, 100);
    expect(note).toMatch(/2,000/);
    expect(note).toMatch(/\b100\b/);
    expect(note).toMatch(/rows/);
    expect(note).toMatch(/columns/);
  });

  it('renders every column and no truncation note under the cap', () => {
    const { container, queryByText } = render(<CsvView {...baseProps(makeCsv(10))} />);
    const dataCols = container.querySelectorAll('colgroup col').length - 1;
    // colCount pads out to MIN_COLS (26) even when the file has fewer.
    expect(dataCols).toBe(26);
    expect(queryByText(/showing the first/)).toBeNull();
  });
});

// The parser stops one row past the cap, which is what tells the note there is more.
describe('CsvView — row cap', () => {
  const tall = (n: number) => Array.from({ length: n }, (_, r) => `${r},x`).join('\n') + '\n';
  it('says rows were cut at 2,001 rows and not at 2,000', () => {
    const over = render(<CsvView {...baseProps(tall(2001))} />);
    expect(over.getByText(/Large sheet/).textContent).toContain(largeSheetNote(true, false, 2000, 100));
    over.unmount();
    const exact = render(<CsvView {...baseProps(tall(2000))} />);
    expect(exact.queryByText(/Large sheet/)).toBeNull();
  });
});
