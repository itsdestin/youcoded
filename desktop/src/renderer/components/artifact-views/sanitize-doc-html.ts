import DOMPurify from 'dompurify';

/**
 * Cleans mammoth's .docx HTML before it is inlined into the app's page: link targets are
 * copied verbatim, so a `javascript:` link would run with window.claude.
 * http(s)/mailto open in a new window (main.ts hands it to the system browser), `#` links
 * stay, anything else loses its href.
 */
let docPurify: typeof DOMPurify | null = null;

function purifier(): typeof DOMPurify {
  if (docPurify) return docPurify;
  // A PRIVATE instance, so the link hook never runs over the mascot sanitizer.
  // The cast covers a types-only gap: the factory wants `trustedTypes` on Window.
  const instance = DOMPurify(window as unknown as Parameters<typeof DOMPurify>[0]);
  instance.addHook('afterSanitizeAttributes', (node) => {
    if (node.nodeName !== 'A' || !node.hasAttribute('href')) return;
    const href = (node.getAttribute('href') ?? '').trim();
    if (/^(https?:|mailto:)/i.test(href)) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    } else if (!href.startsWith('#')) {
      node.removeAttribute('href');
    }
  });
  docPurify = instance;
  return instance;
}

export function sanitizeDocHtml(html: string): string {
  // Fail CLOSED: an unsupported DOMPurify returns its input unchanged, and this is the only
  // defence on mammoth's HTML.
  if (!DOMPurify.isSupported) throw new Error('document viewer unavailable');
  // Keep `target` so the link hook's target=_blank survives.
  return purifier().sanitize(html, { ADD_ATTR: ['target'] });
}
