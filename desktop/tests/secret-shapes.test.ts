// pages sharing task 2: the sharing scanner and the bug-report redaction share one list of key shapes.
import { describe, it, expect } from 'vitest';
import { findSecretShapes, redactSecretShapes, SECRET_SHAPES } from '../src/main/secret-shapes';
import { redactLog } from '../src/main/dev-tools';

const SAMPLES = {
  github: 'ghp_' + 'a'.repeat(30),
  anthropic: 'sk-ant-' + 'b'.repeat(30),
  fineGrained: 'github_pat_' + 'c'.repeat(30),
  openrouter: 'sk-or-' + 'd'.repeat(24),
  openai: 'sk-proj-' + 'e'.repeat(30),
  google: 'AIza' + 'f'.repeat(35),
  slack: 'xoxb-' + '1234567890-abc',
  aws: 'AKIA' + 'A'.repeat(16),
  plaid: 'access-sandbox-' + '0123456789abcdef0123',
  jwt: 'eyJhbGciOiJI.eyJzdWIiOiIx.abcdefghijk',
  bearer: 'Bearer ' + 'z'.repeat(24),
};

describe('secret shapes', () => {
  for (const [name, sample] of Object.entries(SAMPLES)) {
    it(`the scanner and bug-report redaction both see a ${name} key`, () => {
      const text = `before ${sample} after`;
      expect(findSecretShapes(text).length).toBeGreaterThan(0);
      // redactLog is the bug-report path; it must remove exactly what the scanner finds.
      expect(redactLog(text, '').includes(sample)).toBe(false);
      expect(redactSecretShapes(text).includes(sample)).toBe(false);
    });
  }

  it('finds nothing in ordinary text', () => {
    expect(findSecretShapes('My budget: rent 1200, food 400. See https://example.com/page')).toEqual([]);
  });

  it('reports the line of a hit and never the secret itself', () => {
    const hits = findSecretShapes(`line one\nline two ${SAMPLES.github}\n`);
    expect(hits[0].line).toBe(2);
    expect(JSON.stringify(hits)).not.toContain(SAMPLES.github);
  });

  it('keeps redactLog output identical to the shared redaction for key text', () => {
    const text = Object.values(SAMPLES).join('\n');
    expect(redactLog(text, '')).toBe(redactSecretShapes(text));
  });

  it('lists every shape once (no duplicate patterns)', () => {
    const sources = SECRET_SHAPES.map(([re]) => re.source);
    expect(new Set(sources).size).toBe(sources.length);
  });
});

// Review 1 finding 5: more shapes. Samples are assembled from pieces so this file holds no real-looking token.
describe('more key shapes (review 1 #5)', () => {
  const MORE = {
    'PEM private key (RSA)': ['-----BEGIN RSA PRIVATE', ' KEY-----\nMIIEowIBAAKCAQEA' + 'a'.repeat(60) + '\n-----END RSA PRIVATE', ' KEY-----'].join(''),
    'PEM private key (OpenSSH)': '-----BEGIN OPENSSH PRIVATE' + ' KEY-----\nb3BlbnNzaC1rZXk' + 'b'.repeat(40) + '\n-----END OPENSSH PRIVATE' + ' KEY-----',
    'PEM private key (plain)': '-----BEGIN PRIVATE' + ' KEY-----\n' + 'c'.repeat(50),
    'Stripe secret live': 'sk' + '_live_' + 'a1B2c3D4'.repeat(3),
    'Stripe restricted live': 'rk' + '_live_' + 'a1B2c3D4'.repeat(3),
    'Stripe webhook secret': 'whsec' + '_' + 'a1B2c3D4'.repeat(4),
    'SendGrid': 'SG' + '.' + 'a'.repeat(22) + '.' + 'b'.repeat(43),
    'npm': 'npm' + '_' + 'a1B2c3'.repeat(6),
    'GitLab': 'glpat' + '-' + 'a1B2c3D4e5F6g7H8i9J0',
  };
  for (const [name, sample] of Object.entries(MORE)) {
    it(`finds and redacts a ${name}`, () => {
      const text = `x = "${sample}"\n`;
      expect(findSecretShapes(text).length).toBeGreaterThan(0);
      expect(redactLog(text, '').includes(sample.split('\n')[1] ?? sample)).toBe(false);
      expect(redactSecretShapes(text)).not.toContain('a1B2c3D4a1B2c3D4');
    });
  }
  it('redacts the whole body of a private key, not only its header line', () => {
    const body = 'QUJDREVGR0hJSktMTU5PUA' + 'x'.repeat(40);
    const out = redactSecretShapes('-----BEGIN EC PRIVATE' + ' KEY-----\n' + body + '\n-----END EC PRIVATE' + ' KEY-----\nafter');
    expect(out).not.toContain(body);
    expect(out).toContain('after');
  });
  it('leaves look-alike ordinary text alone (low false positives)', () => {
    for (const ok of [
      'sk_test_ is a prefix', 'the npm_config setting', 'whsec_ then nothing', 'SG.short', 'glpat-x', 'BEGIN PUBLIC KEY',
      '-----BEGIN CERTIFICATE-----', 'risk_live_updates are fine', 'task_live_view_of_things_here_ok_ok',
    ]) expect(findSecretShapes(ok), ok).toEqual([]);
  });
});

// Review 1 finding 4: no pattern may take quadratic time on hostile text (page text can be a stranger's).
describe('adversarial input stays fast (review 1 #4)', () => {
  const fast = (label: string, text: string) => it(`${label}`, () => {
    const t0 = performance.now();
    findSecretShapes(text);
    redactSecretShapes(text);
    expect(performance.now() - t0, label).toBeLessThan(1000);
  });
  const MB2 = 2 * 1024 * 1024;
  fast('a 2 MB run of "eyJ" (JWT start repeated)', 'eyJ'.repeat(Math.ceil(MB2 / 3)));
  fast('a 2 MB run of "eyJaaaaaaaa." pieces', 'eyJaaaaaaaaa.'.repeat(Math.ceil(MB2 / 13)));
  fast('"authorization:" then 2 MB of spaces', 'authorization:' + ' '.repeat(MB2));
  fast('2 MB of "Bearer" and spaces', ('Bearer' + ' '.repeat(30)).repeat(Math.ceil(MB2 / 36)));
  fast('2 MB of "-----BEGIN PRIVATE KEY-----" with no end', '-----BEGIN PRIVATE KEY-----\n'.repeat(Math.ceil(MB2 / 27)));
  fast('2 MB of "sk-" repeated', 'sk-'.repeat(Math.ceil(MB2 / 3)));
  fast('2 MB of "SG." repeated', 'SG.'.repeat(Math.ceil(MB2 / 3)));
  fast('100,000 matches on separate lines (the line counter)', ('ghp_' + 'a'.repeat(24) + '\n').repeat(100000));
});
