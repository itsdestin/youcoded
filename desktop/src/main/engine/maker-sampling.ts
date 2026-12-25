// The maker's published reply values for a curated model whose file carries none.
import { SHIPPED_CURATED } from '../models/curated-models';
import { parseGgufName } from '../models/quant-parser';
import { stripSplitSuffix } from '../../shared/gguf-split';
import type { ReplySettings } from '../../shared/model-manager-types';

/** Null for anything but a curated repo's own `<name>-<quant>.gguf`: a finetune is someone else's model.
 *  Keys the file already states are left to the file. */
export function makerSamplingFor(fileName: string, inFile?: Partial<ReplySettings>): Partial<ReplySettings> | null {
  const quant = parseGgufName(fileName)?.quant;
  if (!quant) return null;
  const stem = stripSplitSuffix(fileName.replace(/\.gguf$/i, '')).toLowerCase();
  const entry = SHIPPED_CURATED.find((m) => m.sampling
    && stem === `${m.hfRepo.split('/').pop()!.replace(/-GGUF$/i, '')}-${quant}`.toLowerCase());
  if (!entry?.sampling) return null;
  const out = Object.fromEntries(
    Object.entries(entry.sampling).filter(([key]) => inFile?.[key as keyof ReplySettings] === undefined),
  ) as Partial<ReplySettings>;
  return Object.keys(out).length > 0 ? out : null;
}
