// A MakeDocument call's content as readable text, for its tool card. Tool inputs are unchecked model JSON.
import { asString } from './tool-input';

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const cell = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const line = (cells: unknown): string => list(cells).map(cell).join(' | ');

export function documentOutline(input: Record<string, unknown>): string {
  const out: string[] = [];
  for (const raw of list(input.sheets)) {
    const sheet = record(raw);
    if (out.length) out.push('');
    out.push(`Sheet: ${asString(sheet.name)}`);
    const headers = list(sheet.columns).map((c) => asString(record(c).header));
    if (headers.some(Boolean)) out.push(headers.join(' | '));
    for (const row of list(sheet.rows)) out.push(line(row));
  }
  for (const raw of list(input.blocks)) {
    const block = record(raw);
    if (out.length) out.push('');
    if (block.type === 'bullets') out.push(...list(block.items).map((i) => `• ${cell(i)}`));
    else if (block.type === 'numbered') out.push(...list(block.items).map((i, n) => `${n + 1}. ${cell(i)}`));
    else if (block.type === 'table') {
      if (list(block.header).length) out.push(line(block.header));
      for (const row of list(block.rows)) out.push(line(row));
    } else out.push(asString(block.text));
  }
  return out.join('\n');
}
