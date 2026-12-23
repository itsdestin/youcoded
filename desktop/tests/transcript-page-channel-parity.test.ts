import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bridgeSource } from './helpers/bridge-source';

/**
 * Parity for `transcript:page`. Android is deliberately absent (no on-device paging yet);
 * the shim refuses the call quietly on the phone's own bridge, or App's launch-time first
 * page would feed an `{error}` reply into the reducer.
 */
const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

describe('transcript:page channel parity (desktop + remote; Android is a later cycle)', () => {
  const CHANNEL = 'transcript:page';

  it('declared in shared/backend-contract.ts and preload.ts with the same value', () => {
    expect(read('src/shared/backend-contract.ts')).toContain(`TRANSCRIPT_PAGE: '${CHANNEL}'`);
    expect(bridgeSource('preload')).toContain(`TRANSCRIPT_PAGE: '${CHANNEL}'`);
  });

  it('exposed on preload as requestTranscriptPage', () => {
    expect(bridgeSource('preload')).toMatch(/requestTranscriptPage:\s*\(/);
  });

  // One table entry serves both doors (main/ipc/session.ts).
  it('handled by the channel table entry, which serves the computer and a phone', () => {
    expect(read('src/main/ipc/session.ts')).toContain('IPC.TRANSCRIPT_PAGE');
    expect(read('src/main/remote-server.ts')).not.toContain(`case '${CHANNEL}'`);
  });

  it('sent by remote-shim.ts as a real call, not a no-op stub', () => {
    const shim = bridgeSource('shim');
    expect(shim).toContain(CHANNEL);
    // requestTranscriptReplay shipped as `() => {}` and silently did nothing on
    // the phone for months. Never again on this channel.
    expect(shim).not.toMatch(/requestTranscriptPage:\s*\([^)]*\)\s*=>\s*\{\s*\}/);
  });


  // "Transcript not located" must differ from "no more history": the renderer drops the cursor
  // on the second, on the remote bridge too.
  it('both answering surfaces distinguish "unresolved" from "no more history"', () => {
    expect(read('src/shared/types.ts')).toMatch(/unresolved\?: true/);
    expect(read('src/main/transcript-pager.ts')).toMatch(/unresolved: true/);
  });
});
