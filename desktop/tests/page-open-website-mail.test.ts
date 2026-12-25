// The "Write this email?" question shows the email, not the encoded address line.
import { describe, expect, it } from 'vitest';
import { mailParts } from '../src/renderer/components/pages/PageOpenWebsite';
import { blockedWords, pageErrorDraft } from '../src/renderer/components/pages/page-blocked';

describe('a mail address, read', () => {
  it('splits and decodes it, keeping a plus sign and every other part', () => {
    expect(mailParts(new URL('mailto:maya+maths@x.test?subject=Invoice&body=INVOICE%0A%0ATo%3A%20Maya&bcc=a@b.test&priority=high'))).toEqual([
      { label: 'To', value: 'maya+maths@x.test' },
      { label: 'Bcc', value: 'a@b.test' },
      { label: 'Subject', value: 'Invoice' },
      { label: 'priority', value: 'high' },
      { label: 'Message', value: 'INVOICE\n\nTo: Maya' },
    ]);
  });
  it('lists what follows a # too: a mail program is handed the whole address', () => {
    expect(mailParts(new URL('mailto:maya@x.test?body=hi#&bcc=other@b.test'))).toEqual([
      { label: 'To', value: 'maya@x.test' },
      { label: 'Bcc', value: 'other@b.test' },
      { label: 'Message', value: 'hi#' },
    ]);
  });
  it('has no To line without an address, and keeps a part encoded when decoding would hide characters', () => {
    expect(mailParts(new URL('mailto:?subject=%E2%80%AEtxt'))).toEqual([{ label: 'Subject', value: '%E2%80%AEtxt' }]);
  });
});

describe('words for print and a script error', () => {
  it('says each plainly, with the page’s own words on one line', () => {
    expect(blockedWords('print', '')).toContain('Pages can’t print');
    expect(blockedWords('error', 'a\nb')).toBe('Something in this page stopped working: “a b”');
    expect(pageErrorDraft('boom')).toContain('“boom”');
  });
});
