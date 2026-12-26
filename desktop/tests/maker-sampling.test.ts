// The maker's published reply values apply only to the exact curated download.
import { describe, it, expect } from 'vitest';
import { makerSamplingFor } from '../src/main/engine/maker-sampling';

describe('makerSamplingFor', () => {
  it('recognises a curated download, whatever its quant prefix', () => {
    for (const file of ['Qwen3.5-9B-UD-Q4_K_XL.gguf', 'Qwen3.5-9B-Q8_0.gguf']) {
      expect(makerSamplingFor(file, undefined), file).toMatchObject({ temperature: 0.7, topK: 20 });
    }
  });

  it('leaves a value the file states to the file', () => {
    expect(makerSamplingFor('Qwen3.5-9B-Q8_0.gguf', { temperature: 0.2 })).not.toHaveProperty('temperature');
  });

  it('says nothing about a file that only looks like one', () => {
    for (const file of ['Qwen3.5-9B-abliterated-Q8_0.gguf', 'my-model.gguf']) {
      expect(makerSamplingFor(file, undefined) ?? null, file).toBeNull();
    }
  });
});
