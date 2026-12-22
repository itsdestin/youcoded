// @vitest-environment jsdom
// The Android app's page sends a recording as text; what arrives must be the same bytes (card 267).
import { it, expect } from 'vitest';
import { wavToText } from '../src/renderer/recording/wav-text';

it('turns a recording into text that decodes to the same bytes', async () => {
  const bytes = new Uint8Array(1000).map((_, i) => i % 256);
  expect(new Uint8Array(Buffer.from(await wavToText(bytes), 'base64'))).toEqual(bytes);
});
