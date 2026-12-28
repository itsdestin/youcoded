// What a failed local-model load means and whether retrying helps. Every engine sentence is REAL, captured from the
// pinned engine, except the out-of-memory and "not ready" ones (upstream wording, marked as such).
import { describe, it, expect } from 'vitest';
import { classifyLoadFailure, engineLoadReason, loadFailureText, isRouterLoadFailure } from '../src/main/engine/load-failure';

const ROUTER = (id: string) => `model name=${id} failed to load`;
const real = (id: string, errorLines: string[]) => [
  `2.29.109.803 I srv          load:   --model`,
  `[45273] 0.00.056.041 I srv    load_model: loading model '/x/${id}.gguf'`,
  ...errorLines.map((l) => `[45273] ${l}`),
  `[45273] 0.00.751.790 I srv    operator(): operator(): cleaning up before exit...`,
  `[45273] 0.00.756.333 E srv  llama_server: exiting due to model loading error`,
  `2.29.886.834 I srv    operator(): instance name=${id} exited with status 1`,
  `2.29.887.737 W srv    operator(): got exception: {"error":{"code":500,"message":"model name=${id} failed to load","type":"server_error"}}`,
].join('\n');

const GENERIC_TAIL = (path: string) => [
  `0.00.066.922 E llama_model_load_from_file_impl: failed to load model`,
  `0.00.066.960 E common_fit_params: encountered an error while trying to fit params to free device memory: failed to load model`,
  `0.00.100.514 E srv    load_model: failed to load model, '${path}'`,
];

// [what the engine really wrote] -> [kind, code, the engine's own words as we quote them]
const CASES: { name: string; id: string; lines: string[]; kind: string; code: string; words: string }[] = [
  { name: 'unknown pre-tokenizer (the Qwen4 model)', id: 'Qwen4-35B-A3B-UD-Q6_K_XL-00001-of-00002',
    lines: ["0.00.406.873 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'", ...GENERIC_TAIL('/x/q.gguf')],
    kind: 'permanent', code: 'newer-engine', words: "error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'" },
  { name: 'missing file / unplugged drive', id: 'nope',
    lines: ["0.00.081.832 E gguf_init_from_file: failed to open GGUF file '/t/nope.gguf' (No such file or directory)",
      '0.00.081.892 E llama_model_load: error loading model: llama_model_loader: failed to load model from /t/nope.gguf', ...GENERIC_TAIL('/t/nope.gguf')],
    kind: 'permanent', code: 'file-missing', words: "failed to open GGUF file '/t/nope.gguf' (No such file or directory)" },
  { name: 'empty file', id: 'zero',
    lines: ['0.00.026.833 E gguf_init_from_reader: failed to read magic', '0.00.026.888 E llama_model_load: error loading model: llama_model_loader: failed to load model from /t/zero.gguf', ...GENERIC_TAIL('/t/zero.gguf')],
    kind: 'permanent', code: 'not-gguf', words: 'failed to read magic' },
  { name: 'random bytes, not a model', id: 'junk',
    lines: ["0.00.022.031 E gguf_init_from_reader: invalid magic characters: '????', expected 'GGUF'", ...GENERIC_TAIL('/t/junk.gguf')],
    kind: 'permanent', code: 'not-gguf', words: "invalid magic characters: '????', expected 'GGUF'" },
  { name: 'header cut short', id: 'trunchead',
    lines: ['0.00.026.301 E gguf_init_from_reader: failed to read key-value pairs', ...GENERIC_TAIL('/t/trunchead.gguf')],
    kind: 'permanent', code: 'damaged', words: 'failed to read key-value pairs' },
  { name: 'file cut off mid-way', id: 'trunc',
    lines: ["0.00.066.915 E llama_model_load: error loading model: tensor 'token_embd.weight' data is not within the file bounds, model is corrupted or incomplete", ...GENERIC_TAIL('/t/trunc.gguf')],
    kind: 'permanent', code: 'damaged', words: "tensor 'token_embd.weight' data is not within the file bounds, model is corrupted or incomplete" },
  // Upstream wording (not captured here):
  { name: 'unknown architecture (upstream wording)', id: 'arch',
    lines: ["0.00.010.000 E llama_model_load: error loading model: error loading model architecture: unknown model architecture: 'foo'", ...GENERIC_TAIL('/t/a.gguf')],
    kind: 'permanent', code: 'newer-engine', words: "error loading model architecture: unknown model architecture: 'foo'" },
  { name: 'out of memory (upstream wording)', id: 'big',
    lines: ['0.00.010.000 E ggml_vulkan: Device memory allocation of size 34359738368 failed.', '0.00.010.001 E llama_model_load: error loading model: unable to allocate Vulkan0 buffer', ...GENERIC_TAIL('/t/b.gguf')],
    kind: 'memory', code: 'out-of-memory', words: 'Device memory allocation of size 34359738368 failed.' },
  { name: 'a "failed to load" wrapper written BEFORE the specific line is skipped (ordering not seen from b10665, guarded anyway)', id: 'order',
    lines: ['0.00.010.000 E llama_model_load_from_file_impl: failed to load model', "0.00.010.001 E gguf_init_from_reader: invalid magic characters: '????', expected 'GGUF'", ...GENERIC_TAIL('/t/o.gguf')],
    kind: 'permanent', code: 'not-gguf', words: "invalid magic characters: '????', expected 'GGUF'" },
  { name: 'nothing the engine said is recognised', id: 'odd',
    lines: ['0.00.010.000 E llama_model_load: error loading model: something nobody has seen before', ...GENERIC_TAIL('/t/o.gguf')],
    kind: 'unknown', code: 'unknown-load-failure', words: 'something nobody has seen before' },
];

describe('the load-failure classifier, on the engine\'s real sentences', () => {
  it.each(CASES)('$name', ({ id, lines, kind, code, words }) => {
    const reason = engineLoadReason(real(id, lines), id);
    expect(reason).toBe(words);
    const f = classifyLoadFailure({ status: 500, routerMessage: ROUTER(id), engineReason: reason });
    expect(f.kind).toBe(kind);
    expect(f.code).toBe(code);
    expect(f.engineWords).toBe(words);
  });

  it('a bare "failed to load" with no engine words is unknown and quotes the router - no cause is invented', () => {
    const f = classifyLoadFailure({ status: 500, routerMessage: ROUTER('x'), engineReason: '' });
    expect(f).toMatchObject({ kind: 'unknown', code: 'unknown-load-failure', engineWords: ROUTER('x') });
  });

  it.each([
    [null, 'ECONNREFUSED 127.0.0.1:9970'], [null, 'socket hang up'], [503, 'Loading model'], [504, ''], [429, 'server is busy'],
  ])('a passing condition (status %s, "%s") is temporary', (status, msg) => {
    const f = classifyLoadFailure({ status: status as any, routerMessage: msg, engineReason: '' });
    expect(f.kind).toBe('temporary');
    expect(f.code).toBe('engine-busy');
  });

  it('a permanent word beats a busy status: a 503 that says the file is gone is still permanent', () => {
    expect(classifyLoadFailure({ status: 503, routerMessage: 'failed to open GGUF file (No such file or directory)', engineReason: '' }).kind).toBe('permanent');
  });

  it('reads the reason of the model that failed, not a neighbour that failed just before', () => {
    const both = real('First', ["0.00.1 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'a'"])
      + '\n' + real('Second', ['0.00.2 E gguf_init_from_reader: invalid magic characters: \'????\', expected \'GGUF\'']);
    expect(engineLoadReason(both, 'First')).toMatch(/pre-tokenizer/);
    expect(engineLoadReason(both, 'Second')).toMatch(/invalid magic/);
    expect(engineLoadReason(both, 'Third')).toBe('');
  });

  it('only the router\'s own wording marks a load failure; other server errors are left alone', () => {
    expect(isRouterLoadFailure(ROUTER('x'))).toBe(true);
    expect(isRouterLoadFailure('the request exceeds the available context size')).toBe(false);
  });

  it('the stored note carries the plain sentence and the engine\'s words', () => {
    const f = classifyLoadFailure({ status: 500, routerMessage: ROUTER('q'), engineReason: "error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'" });
    expect(loadFailureText(f)).toBe("This model needs a newer version of the local engine than YouCoded has. (error loading model vocabulary: unknown pre-tokenizer type: 'qwen4')");
  });
});

describe('an option the engine cannot read (b13146 output, printed with no log level)', () => {
  const output = [
    '0.45.589.796 I srv          load:   --model',
    '[37495] error while handling argument "--ctx-size": stoi',
    '[37495] ',
    '[37495] usage:',
    '0.45.605.970 I srv           run: instance name=m exited with status 1',
  ].join('\n');

  it('keeps the engine words', () => {
    expect(engineLoadReason(output, 'm')).toBe('error while handling argument "--ctx-size": stoi');
  });

  it('does not blame the model file for a missing add-on file', () => {
    const lora = "failed to open '/nonexistent.gguf': No such file or directory";
    const f = classifyLoadFailure({ status: 500, routerMessage: 'model name=m failed to load', engineReason: lora });
    expect(f.plain).toBe(lora);
    expect(f.code).toBe('unknown-load-failure');
  });
});
