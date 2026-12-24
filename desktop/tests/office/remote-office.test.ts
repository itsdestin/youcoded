import { describe, expect, it } from 'vitest';
import { officeAtHost } from '../../src/renderer/remote-office';

describe('officeAtHost', () => {
  const office = {
    open: async () => ({ ok: true as const, token: 't', origin: 'office://t', phone: { port: 9920, key: 'k' } }),
    status: async () => ({ available: true, recent: [], project: null, phonePort: 9920 }),
  };
  it('names the computer, not the page: a phone app’s own page comes from the phone', async () => {
    let host = '100.64.0.5';
    const at = officeAtHost(office, () => host);
    expect(await at.open('/x')).toMatchObject({ origin: 'http://100.64.0.5:9920', key: 'k' });
    host = 'desk.tail1.ts.net';
    expect(await at.status(null)).toMatchObject({ editorOrigin: 'http://desk.tail1.ts.net:9920' });
  });
  it('leaves a refusal alone', async () => {
    expect(await officeAtHost({ ...office, open: async () => ({ ok: false, message: 'no' }) }, () => 'h').open('/x')).toEqual({ ok: false, message: 'no' });
  });
});
