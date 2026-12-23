// What Ctrl+C copies for a selected spreadsheet rectangle. The grid draws only visible cells,
// so copy is built from the DATA: tab between cells, newline between rows. A cell under a merge
// is an empty field (columns stay aligned); text with a tab, newline or quote is quoted.

export interface CopyModel {
  /** Rows / columns that hold data; the blank padding the viewers draw past them is not copied. */
  usedRows: number;
  usedCols: number;
  /** The shown text of a cell, 0-based. */
  text: (r: number, c: number) => string;
}

const quote = (t: string) => (/[\t\n\r"]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t);

export function rangeToTsv(
  model: CopyModel, isCovered: (r: number, c: number) => boolean,
  r0: number, c0: number, r1: number, c1: number,
): string {
  const lastR = Math.min(r1, model.usedRows - 1), lastC = Math.min(c1, model.usedCols - 1);
  if (r0 > lastR || c0 > lastC) return '';
  // ONE cell is plain text: doubled quotes would show in a chat or text field.
  if (r0 === r1 && c0 === c1) return isCovered(r0, c0) ? '' : model.text(r0, c0);
  const lines: string[] = [];
  for (let r = r0; r <= lastR; r++) {
    const fields: string[] = [];
    for (let c = c0; c <= lastC; c++) fields.push(isCovered(r, c) ? '' : quote(model.text(r, c)));
    lines.push(fields.join('\t'));
  }
  return lines.join('\n');
}
