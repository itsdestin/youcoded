// `videoPlayback` on the bridge is a test seam that hands the camera host a fake peer, which
// would see every frame and address: no real bridge may set it.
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
