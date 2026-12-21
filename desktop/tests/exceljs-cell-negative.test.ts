import { describe, it, expect } from 'vitest';
import { formatCellNumber } from '../src/renderer/components/artifact-views/exceljs-cell';

// WHY: negative currency used to show "$-1,234.50"; the negative section of the
// format was ignored. Each case here keeps the sign visible.
describe('formatCellNumber negatives', () => {
  it.each([
    ['$#,##0.00', -1234.5, '-$1,234.50'],
    ['$#,##0.00;($#,##0.00)', -1234.5, '($1,234.50)'],
    ['$#,##0.00;-$#,##0.00', -1234.5, '-$1,234.50'],
    ['#,##0;-#,##0', -1234.5, '-1,235'],
    ['0.00;[Red]-0.00', -1.234, '-1.23'],
    ['#,##0;[Red]-#,##0', -1234, '-1,234'],
    ['0.00;[Red]($0.00)', -2, '($2.00)'],
    ['$#,##0.00;($#,##0.00)', 1234.5, '$1,234.50'],
    ['0.0%', -0.05, '-5.0%'],
    ['0.00', -1.5, '-1.50'],
    ['0.00"a;b";-0.00', -1.5, '-1.50'],
  ])('%s with %s', (fmt, v, out) => {
    expect(formatCellNumber(v, fmt)).toBe(out);
  });
});
