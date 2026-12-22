// The camera-video host takes its peer connection and frame source from the
// bridge's `videoPlayback` property so a test can run without a camera. That is
// a way to hand the host a fake peer that sees every raw picture and network
// address, so no real bridge may set it: it would silently swap the browser's
// own WebRTC out from under every page.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

const SRC = join(__dirname, '..', 'src');
const read = (rel: string) => readFileSync(join(SRC, rel), 'utf8');

describe('the videoPlayback seam is for stand-ins alone', () => {
  it.each(['main/preload.ts', 'renderer/remote-shim.ts', 'renderer/remote-pages-bridge.ts'])('%s never sets it', (file) => {
    expect(read(file)).not.toContain('videoPlayback');
  });

  it('the host does read it (so this pin is looking at the right name)', () => {
    expect(read('renderer/components/pages/use-page-sockets.ts')).toContain('videoPlayback');
  });
});
