// A real sealed frame (test helper for keeper-path.test.ts): the keeper path reads the sealed group out of the header, so a fake byte string will not do.
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { FrameSender } from '../../src/main/mesh/crypto/frames';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { noteBody } from '../../src/main/mesh/wire';

export function sealedFrame(group: string): Buffer {
  const id = generateIdentity();
  const sender = new FrameSender({ identity: id, setId: Buffer.alloc(32, 1), padding: 'buckets' });
  return sender.seal({ secret: newSetSecret(), gen: 1, group, kind: 'note', body: noteBody('x'), to: null });
}
