// binary-frame.ts — one answer that carries file bytes as a WebSocket BINARY frame instead of base64 inside JSON.
//
// WHY (2026-12-21 phone speed): a phone (and the Android app's own page) used to get a picture as base64 text inside a JSON
// answer: the engine encoded it (+33 % size, a synchronous pass), the socket carried the bigger text, and the page decoded it
// with a character loop. A binary frame carries the bytes as they are over the SAME authenticated socket, so there is no new
// door, token, port or CSP rule to get wrong.
//
// Layout: [4 bytes, big-endian: header length N][N bytes: UTF-8 JSON `{type, id, payload}`][the rest: the bytes].
// The payload in the header is the answer WITHOUT its `bytes`; the reader puts them back as `payload.bytes`.
// Both sides use this one file so the two halves cannot drift.

const HEADER_LEN_BYTES = 4;

/** What a binary answer's header holds: the same `{type, id, payload}` a JSON answer would, minus the bytes. */
export interface BinaryFrameHeader { type: string; id: string; payload: Record<string, unknown> }

/** Build the frame. `bytes` is copied once (one memcpy; the old route was a base64 encode). */
export function encodeBinaryFrame(header: BinaryFrameHeader, bytes: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(HEADER_LEN_BYTES + head.length + bytes.length);
  new DataView(out.buffer).setUint32(0, head.length, false);
  out.set(head, HEADER_LEN_BYTES);
  out.set(bytes, HEADER_LEN_BYTES + head.length);
  return out;
}

/** Take a frame apart, or null when it is not one (too short, header longer than the frame, header not an answer). The bytes
 *  are a VIEW into the frame's own buffer, not a copy. */
export function decodeBinaryFrame(frame: ArrayBuffer | Uint8Array): { type: string; id: string; payload: Record<string, unknown> & { bytes: Uint8Array } } | null {
  const u8 = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  if (u8.length < HEADER_LEN_BYTES) return null;
  const headLen = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0, false);
  if (headLen > u8.length - HEADER_LEN_BYTES) return null;
  let header: any;
  try { header = JSON.parse(new TextDecoder().decode(u8.subarray(HEADER_LEN_BYTES, HEADER_LEN_BYTES + headLen))); } catch { return null; }
  if (typeof header?.type !== 'string' || typeof header?.id !== 'string') return null;
  const bytes = u8.subarray(HEADER_LEN_BYTES + headLen);
  return { type: header.type, id: header.id, payload: { ...(header.payload ?? {}), bytes } };
}
