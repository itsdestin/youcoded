// pages sharing review 1 findings 4 and 5: the sharing scanner's own patterns stay fast and catch more.
import { describe, it, expect } from 'vitest';
import { scanText } from '../src/main/pages/sharing/content-scan';

const fast = (label: string, text: string) => it(label, () => {
  const t0 = performance.now();
  scanText(text, 'page.html', { homeDir: '/home/sam', osUser: 'sam', githubLogin: 'samuel-moss' });
  expect(performance.now() - t0, label).toBeLessThan(1000);
});
const MB2 = 2 * 1024 * 1024;

describe('content scan: adversarial text (review 1 #4)', () => {
  fast('"authorization:" then 2 MB of spaces', 'authorization:' + ' '.repeat(MB2));
  fast('"authorization: \'" then 2 MB of spaces', 'authorization: "' + ' '.repeat(MB2));
  fast('2 MB of "authorization " repeated', 'authorization '.repeat(Math.ceil(MB2 / 14)));
  fast('2 MB of "authorization:" repeated', 'authorization:'.repeat(Math.ceil(MB2 / 14)));
  fast('2 MB of "http://a:" repeated (credentials-in-url)', 'http://a:'.repeat(Math.ceil(MB2 / 9)));
  fast('2 MB of "http://" then colons and letters', 'http://' + 'a:'.repeat(MB2 / 2));
  fast('100,000 findings on separate lines (the line counter)', ('x@example.com\n').repeat(100000));
  fast('100,000 findings on one line', ('x@example.com ').repeat(100000));
  fast('a 2 MB line of digits', '1'.repeat(MB2));
});

describe('content scan: credentials in a URL (review 1 #5)', () => {
  it('blocks https://user:pass@host and names the kind, without echoing it', () => {
    const f = scanText('fetch("https://sam:hunter2@db.example.com/x")', 'page.html');
    expect(f).toContainEqual({ tier: 'blocked', kind: 'credentials-in-url', file: 'page.html', line: 1 });
    expect(JSON.stringify(f)).not.toContain('hunter2');
  });
  it('does not block ordinary URLs, ports, or a user name with no password', () => {
    for (const ok of ['https://example.com/a', 'http://localhost:8080/x', 'https://sam@example.com/', 'see mailto:a@b.co', 'time 10:30@home']) {
      expect(scanText(ok, 'f').filter((x) => x.kind === 'credentials-in-url'), ok).toEqual([]);
    }
  });
  it('still blocks the Authorization header literal', () => {
    expect(scanText('headers: { authorization: "Basic abcdefgh" }', 'f').some((x) => x.kind === 'authorization-header')).toBe(true);
    expect(scanText('Authorization = \'Token abcdefg\'', 'f').some((x) => x.kind === 'authorization-header')).toBe(true);
  });
  it('line numbers are right with many lines before the hit', () => {
    const f = scanText('a\n'.repeat(5000) + 'contact me@example.com\n', 'f');
    expect(f).toContainEqual({ tier: 'asked', kind: 'email-address', file: 'f', line: 5001 });
  });
});
