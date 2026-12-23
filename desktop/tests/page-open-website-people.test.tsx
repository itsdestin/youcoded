// @vitest-environment jsdom
// The "Write this email?" box scrolls, so how many people are on each line is said above it.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { PageOpenWebsite } from '../src/renderer/components/pages/PageOpenWebsite';

afterEach(cleanup);

function summary(url: string): string | null {
  render(<EscCloseProvider><PageOpenWebsite page={{ id: 'p', name: 'Invoices' } as any} url={url} onConfirm={async () => null} onClose={() => {}} /></EscCloseProvider>);
  const el = document.querySelector('[data-mail-people]');
  if (!el) return null;
  expect(el.closest('[data-open-address]')).toBeNull();
  return el.textContent;
}

describe('who an email goes to, said before the list', () => {
  it('counts every line, across repeated and encoded parts', () => {
    const to = Array.from({ length: 12 }, (_, i) => `p${i}@x.test`).join(',');
    expect(summary(`mailto:${to}?cc=a@x.test;b@x.test&bcc=c@x.test&cc=%22Doe,%20Jo%22%20%3Cjo@x.test%3E`))
      .toBe('To: 12 people · Cc: 3 people · Bcc: 1 person');
  });
  it('counts addresses in a line that had to stay encoded', () => {
    expect(summary('mailto:a@x.test?bcc=b@x.test%2Cc@x.test%E2%80%AE')).toBe('To: 1 person · Bcc: 2 people');
  });
  it('is not talked down by stray quote marks around other addresses', () => {
    expect(summary('mailto:?bcc=a@x.test%22,evil@y.test,%22b@x.test')).toBe('Bcc: 3 people');
  });
  it('says nothing for a short email to a few people in To', () => {
    expect(summary('mailto:a@x.test,b@x.test?subject=Hi')).toBeNull();
  });
});
