import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'events';

const hoisted = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('https', () => ({ get: hoisted.get, default: { get: hoisted.get } }));
vi.mock('electron', () => ({ app: { getPath: () => require('os').tmpdir() + '/cl-test-' + process.pid, getVersion: () => '1.0.0' } }));

import { getChangelog } from '../src/main/changelog-service';

function respond(statusCode: number, chunks: Buffer[], headers: any = {}) {
  return (_u: any, _o: any, cb: any) => {
    const res: any = new EventEmitter(); res.statusCode = statusCode; res.headers = headers;
    const req: any = new EventEmitter(); req.destroy = () => {};
    setImmediate(() => { cb(res); chunks.forEach(c => res.emit('data', c)); res.emit('end'); });
    return req;
  };
}

describe('changelog fetch', () => {
  // WHY braces: returning the mock from beforeEach makes vitest call it as cleanup.
  beforeEach(() => { hoisted.get.mockReset(); });
  it('keeps multi-byte characters split across chunks', async () => {
    const buf = Buffer.from('## v1.0.0\n- a — b\n');
    const i = buf.indexOf(0xe2) + 1; // split inside the em dash
    hoisted.get.mockImplementation(respond(200, [buf.subarray(0, i), buf.subarray(i)]));
    const r = await getChangelog({ forceRefresh: true });
    expect(r.markdown).toBe('## v1.0.0\n- a — b\n');
  });
  it('follows 307/308 redirects', async () => {
    hoisted.get.mockImplementationOnce(respond(308, [], { location: 'https://x/y' }))
      .mockImplementationOnce(respond(200, [Buffer.from('## v1.0.0\nhi')]));
    const r = await getChangelog({ forceRefresh: true });
    expect(r.markdown).toBe('## v1.0.0\nhi');
  });
});
