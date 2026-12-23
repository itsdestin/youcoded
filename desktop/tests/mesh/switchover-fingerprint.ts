// A content fingerprint of one chat file: how many lines, the chain value after them (raw bytes) and the chain over conversation lines only.
//
// WHY the same function the store uses (store/adapter.ts `poll`): the value this returns for a file is, by construction, the value the Mesh store reports as `head.hash` /
// `head.conversationHash` once it holds that file. So "the file and the store agree" is a plain equality, and the design's rule "compare copies by the conversation chain, not the raw chain"
// (4.3 step 5; bookkeeping lines must not make two copies look different) is available next to the strict raw comparison.
// Chat text never leaves this function: only counts and hashes.
import { poll, initAdapterState, isRewritten } from '../../src/main/mesh/store/adapter';
import { defaultChainSeeds, type RuntimeKind } from '../../src/main/mesh/store/chain';

export interface Fingerprint { lines: number; convLines: number; hash: string; convHash: string; bytes: number; torn: number }
export interface Unreadable { unreadable: string }

export async function fingerprintFile(file: string, runtime: RuntimeKind, chatId: string): Promise<Fingerprint | Unreadable> {
  const seeds = defaultChainSeeds({ chatId, version: Buffer.alloc(0), segment: 0 });
  let state = initAdapterState(seeds);
  let torn = 0;
  for (;;) {
    // scrubBytesPerPoll 0: this is a one-shot read, the rolling integrity scrub belongs to the long-running feed
    const r = await poll(file, state, { runtime, seeds, scrubBytesPerPoll: 0 });
    if (isRewritten(r)) return { unreadable: r.rewritten };
    state = r.state; torn = r.tornBytes;
    if (!r.more) break;
  }
  return { lines: state.lines, convLines: state.convLines, hash: state.chain, convHash: state.conv, bytes: state.offset, torn };
}
