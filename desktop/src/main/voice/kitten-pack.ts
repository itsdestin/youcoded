// Converts a downloaded KittenTTS 2 language pack into what sherpa-onnx reads,
// on this computer (we host nothing):
//   model.onnx: append metadata (appending a protobuf repeated field is valid)
//   voices.npz -> voices.bin, speakers in the app's order
//   vocab.json -> tokens.txt
import { promises as fsp } from 'fs';
import * as path from 'path';

/** Each speaker: 510 rows of 256 4-byte numbers. */
const STYLE_ROWS = 510, STYLE_WIDTH = 256, SPEAKER_BYTES = STYLE_ROWS * STYLE_WIDTH * 4;

function varint(n: number): Buffer {
  const out: number[] = [];
  do { const b = n & 127; n >>>= 7; out.push(n ? b | 128 : b); } while (n);
  return Buffer.from(out);
}
const field = (no: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([(no << 3) | 2]), varint(body.length), body]);
/** ModelProto.metadata_props is field 14; entry { key = 1, value = 2 }. */
export function onnxMetadata(meta: Record<string, string>): Buffer {
  return Buffer.concat(Object.entries(meta).map(([k, v]) => field(14, Buffer.concat([field(1, Buffer.from(k)), field(2, Buffer.from(v))]))));
}

/** Strict: any other shape would come out as noise, so fail the install. */
export function readSpeakers(npz: Buffer, speakers: string[]): Buffer {
  const found = new Map<string, Buffer>();
  let end = npz.length - 22;
  while (end >= 0 && npz.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('The voice file is not a readable archive.');
  let at = npz.readUInt32LE(end + 16);
  for (let i = npz.readUInt16LE(end + 10); i > 0; i--) {
    const method = npz.readUInt16LE(at + 10), size = npz.readUInt32LE(at + 24), nameLen = npz.readUInt16LE(at + 28), local = npz.readUInt32LE(at + 42);
    const name = npz.toString('utf8', at + 46, at + 46 + nameLen);
    if (method !== 0) throw new Error(`The voice file stores ${name} in a way this app does not read.`);
    const start = local + 30 + npz.readUInt16LE(local + 26) + npz.readUInt16LE(local + 28);
    found.set(name, npz.subarray(start, start + size));
    at += 46 + nameLen + npz.readUInt16LE(at + 30) + npz.readUInt16LE(at + 32);
  }
  return Buffer.concat(speakers.map((s) => {
    const npy = found.get(`${s}.npy`);
    if (!npy) throw new Error(`The voice file has no speaker called ${s}.`);
    const head = 10 + npy.readUInt16LE(8);
    if (!/'descr': '<f4'.*'fortran_order': False/.test(npy.toString('latin1', 10, head)) || npy.length - head !== SPEAKER_BYTES) throw new Error(`The speaker ${s} is not in the expected form.`);
    return npy.subarray(head);
  }));
}

export function tokensText(vocab: Record<string, number>): string {
  // sherpa-onnx looks up padding as `$`; the pack omits it (number 0).
  return Object.entries({ $: 0, ...vocab }).map(([k, i]) => `${k} ${i}\n`).join('');
}

export async function convertKittenPack(dir: string, o: { model: string; espeak: string; speakers: string[] }): Promise<void> {
  const voices = readSpeakers(await fsp.readFile(path.join(dir, 'voices.npz')), o.speakers);
  await fsp.writeFile(path.join(dir, 'voices.bin'), voices);
  await fsp.writeFile(path.join(dir, 'tokens.txt'), tokensText(JSON.parse(await fsp.readFile(path.join(dir, 'vocab.json'), 'utf8'))));
  await fsp.appendFile(path.join(dir, o.model), onnxMetadata({
    model_type: 'kitten-tts', sample_rate: '24000', version: '2', n_speakers: String(o.speakers.length), has_espeak: '1', voice: o.espeak, max_token_len: '400',
    start_id: '0', end_id: '10', pad_id: '0', add_pad_after_end: '1', speaker_names: o.speakers.join(','), style_dim: `${STYLE_ROWS},${STYLE_WIDTH}`,
  }));
  await fsp.rm(path.join(dir, 'voices.npz')); await fsp.rm(path.join(dir, 'vocab.json'));
}
