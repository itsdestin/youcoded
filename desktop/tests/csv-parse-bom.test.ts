import { describe, it, expect } from 'vitest';
import { parseDelimited } from '../src/renderer/components/artifact-views/csv-parse';

describe('parseDelimited BOM', () => {
  it('ignores a leading byte-order mark before a quoted first header', () => {
    const rows = parseDelimited('﻿"Last, First",Age\n"Moss, Destin",40', ',');
    expect(rows).toEqual([['Last, First', 'Age'], ['Moss, Destin', '40']]);
  });
});
