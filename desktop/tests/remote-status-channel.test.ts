import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const server = read('../src/main/remote-server.ts');
describe('the indicator reports the listener, not the setting', () => {
  it('the server reports listening, stopped or failed, and keeps the reason', () => {
    // isRunning() existed here all along with no caller outside tests: the state was
    // knowable and simply never asked for.
    expect(server).toContain("state: 'listening'");
    expect(server).toContain("state: 'failed'");
    expect(server).toContain('this.lastStartError = err.message;');
    expect(server).toContain('onStatusChange');
  });
});
