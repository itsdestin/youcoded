// "Open this website?" — asked before a page opens an address in the browser
// (pages-finish deck 1, Q-popups: "Ask, unless the site is already approved";
// approved screen S-open-website).
//
// WHY ask at all: the address itself can carry information. A page that reads
// your chats or uses a saved key could open an address with that information in
// it, and before this any page could open any address with no question. A link
// to a site the page may already reach, or one the person said not to ask
// about again, opens straight away (shared/page-open-rule.ts decides); everything
// else stops here, with the WHOLE address shown so nothing leaves unseen.
//
// Shape: a one-job popup (guide "Popups": Rename session, Connect OpenRouter) —
// one card holding the words, the address, the "don't ask again" switch and the
// two stacked buttons, main on top. The switch is off every time: remembering a
// site is a choice made per ask, and Page settings lists it so it can be undone.
//
// WHY no Enter (design review 1, finding 13): the page can raise this while the
// person is typing in it, and an Enter meant for the page must never open a site.
import { useState } from 'react';
import { PAGE_SESSION_HIDDEN_CHARS, type PageSummary } from '../../../shared/pages-types';
import { Button, CARD_LEVEL_2, ErrorState, SettingRow, Toggle } from '../ui';
import { Dialog } from '../ui/Dialog';
import { OneJobCard, OneJobText } from '../ui/OneJobCard';
import { splitAddress } from './page-connections';

const MAIL_LABELS: Record<string, string> = { to: 'To', cc: 'Cc', bcc: 'Bcc', subject: 'Subject', body: 'Message' };
// Everyone who gets it comes first and the message last: a long one would otherwise push a Bcc out of sight.
const MAIL_ORDER = ['To', 'Cc', 'Bcc', 'Subject'];
const mailRank = (label: string) => (label === 'Message' ? MAIL_ORDER.length + 1 : MAIL_ORDER.indexOf(label) >= 0 ? MAIL_ORDER.indexOf(label) : MAIL_ORDER.length);

/** Decoded for reading; kept as written when it cannot be decoded, or would hide characters. */
function readable(part: string): string {
  try {
    const text = decodeURIComponent(part);
    return PAGE_SESSION_HIDDEN_CHARS.test(text) ? part : text;
  } catch { return part; }
}

/** A mail address as the email it will become. Every part of it is listed, so nothing leaves unseen.
 *  Not URLSearchParams: in a mail address "+" is a plus sign, not a space. */
export function mailParts(url: URL): Array<{ label: string; value: string }> {
  // Split from the whole address, not url.search: that stops at a "#", and the mail program is handed what follows it.
  const rest = url.href.slice(url.protocol.length);
  const q = rest.indexOf('?');
  const parts = [{ label: 'To', value: readable(q < 0 ? rest : rest.slice(0, q)) }];
  for (const pair of (q < 0 ? '' : rest.slice(q + 1)).split('&').filter(Boolean)) {
    const at = pair.indexOf('=');
    const name = readable(at < 0 ? pair : pair.slice(0, at));
    const value = at < 0 ? '' : readable(pair.slice(at + 1));
    const label = MAIL_LABELS[name.toLowerCase()] ?? name;
    if (label === 'To' && !parts[0].value) parts[0].value = value; else parts.push({ label, value });
  }
  return parts.filter((p) => p.value).sort((a, b) => mailRank(a.label) - mailRank(b.label));
}

/** How many get the email, when the list could hide some: any Cc or Bcc, or more than a few. Said above the box
 *  because the box scrolls. A line kept encoded still counts its encoded commas. */
function peopleLine(parts: Array<{ label: string; value: string }>): string | null {
  const counts = ['To', 'Cc', 'Bcc'].map((label) => ({ label, n: parts.filter((p) => p.label === label)
    // A comma inside a quoted name does not start another person. Quoted text holding an @ is left alone, so stray
    // quote marks cannot swallow an address and lower the count.
    .flatMap((p) => p.value.replace(/"[^"@%]*"/g, 'x').split(/,|;|%2C|%3B/i)).filter((a) => a.trim()).length }))
    .filter((c) => c.n > 0);
  const total = counts.reduce((sum, c) => sum + c.n, 0);
  if (total <= 3 && !counts.some((c) => c.label !== 'To')) return null;
  return counts.map((c) => `${c.label}: ${c.n} ${c.n === 1 ? 'person' : 'people'}`).join(' · ');
}

/** The address as it is read: the real website solid, its front dim, then the
 *  rest of the address (path and anything after it) in full, so information
 *  riding in it can be seen. A mail address is shown as its email. */
function FullAddress({ url }: { url: URL }) {
  if (url.protocol === 'mailto:') {
    const parts = mailParts(url);
    if (parts.length === 0) return null;
    const people = peopleLine(parts);
    return (
      <>
        {people && <div data-mail-people><OneJobText>{people}</OneJobText></div>}
        <div className={`${CARD_LEVEL_2} px-3 py-2 text-sm leading-relaxed break-words select-text max-h-40 overflow-y-auto scroll-mask`} data-open-address="mailto">
          {parts.map((p, i) => (
            <div key={i} className="whitespace-pre-wrap">
              <span className="text-fg-dim">{p.label}: </span><span className="text-fg">{p.value}</span>
            </div>
          ))}
        </div>
      </>
    );
  }
  const { prefix, site } = splitAddress(url.hostname);
  const rest = `${url.port ? `:${url.port}` : ''}${url.pathname === '/' && !url.search && !url.hash ? '' : url.pathname}${url.search}${url.hash}`;
  return (
    <div className={`${CARD_LEVEL_2} px-3 py-2 text-sm leading-relaxed break-all select-text max-h-32 overflow-y-auto scroll-mask`} data-open-address={url.hostname}>
      <span className="text-fg-dim">{`${url.protocol}//${prefix}`}</span>
      <span className="text-fg font-medium">{site}</span>
      <span className="text-fg-dim">{rest}</span>
    </div>
  );
}

/** `onConfirm` does the opening (the host knows whether this screen can open an
 *  address itself) and answers null, or the sentence to show when it failed. */
export function PageOpenWebsite({ page, url, onConfirm, onClose }: {
  page: PageSummary | null;
  url: string | null;
  onConfirm: (url: string, remember: boolean) => Promise<string | null>;
  onClose: (cancelled: boolean) => void;
}) {
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  let parsed: URL | null = null;
  try { parsed = url ? new URL(url) : null; } catch { parsed = null; }
  const open = page !== null && parsed !== null;
  const mail = parsed?.protocol === 'mailto:';
  const close = (cancelled: boolean) => { setRemember(false); setFailure(null); onClose(cancelled); };
  const go = async () => {
    if (!url || busy) return;
    setBusy(true);
    setFailure(null);
    const problem = await onConfirm(url, remember && !mail).catch(() => "The address couldn't be opened.");
    setBusy(false);
    if (problem) setFailure(problem); else close(false);
  };
  const site = parsed && !mail ? splitAddress(parsed.hostname).site : '';
  const addressed = !!parsed && mail && mailParts(parsed).some((p) => p.label === 'To');
  return (
    <Dialog screen="pages/page/open-website" open={open} onClose={() => close(true)} layer={3} size="panel" title={mail ? 'Write this email?' : 'Open this website?'}>
      {page && parsed && (
        <OneJobCard
          actions={<>
            <Button variant="primary" onClick={() => { void go(); }} disabled={busy}>{mail ? 'Open in mail' : 'Open in browser'}</Button>
            <Button variant="secondary" onClick={() => close(true)}>Cancel</Button>
          </>}
        >
          <OneJobText>{!mail ? `${page.name} wants to open this address in your web browser:`
            : addressed ? `${page.name} wants to start an email in your mail program:`
            : `${page.name} wants to start a new email in your mail program:`}</OneJobText>
          <FullAddress url={parsed} />
          <OneJobText under>{mail ? 'You see the email before it is sent.' : `Anything in the address goes to ${site} when it opens.`}</OneJobText>
          {/* No switch for mail: there is no site to remember (design review 1, finding 4). */}
          {!mail && (
            <SettingRow
              header
              variant="item"
              title={`Don't ask again for ${site}`}
              description="Only for this page. You can change it in Page settings."
              control={<Toggle checked={remember} onChange={setRemember} aria-label={`Don't ask again for ${site}`} />}
            />
          )}
          {failure && <ErrorState variant="inline" message={failure} onRetry={() => { void go(); }} />}
        </OneJobCard>
      )}
    </Dialog>
  );
}
