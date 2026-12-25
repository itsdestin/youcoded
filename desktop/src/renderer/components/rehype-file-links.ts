import type { Plugin } from 'unified';
import type { Root, Element, Parent, RootContent } from 'hast';
import { DOMAIN_FIRST_SEGMENT_RE, looksLikeExtension } from '../hooks/useInlineFilepathDetector';

/**
 * The file a `file:` link points at, or null if not openable; `#L12` is dropped.
 * Only an empty or `localhost` host: `file://server/share` would make Windows contact the server.
 */
export function filePathOfHref(href: string): string | null {
  const match = /^file:\/\/(?:localhost)?(\/[^?#]*)(?:[?#].*)?$/i.exec(href);
  if (!match) return null;
  let path: string;
  try { path = decodeURIComponent(match[1]); } catch { return null; /* benign: a broken %xx names no file */ }
  // Check after decoding: %00, and paths decoding to //server/share.
  if (path.includes('\0') || /^[\\/]{2}/.test(path) || path.endsWith('/')) return null;
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

/**
 * The file a markdown link names when its address is a path, not a web address: `Alvarez%202019.pdf#page=3`,
 * `/home/me/notes.md`, `C:/x/a.pdf`. `page` is the `#page=N` of a PDF citation.
 */
export function fileLinkTarget(href: string): { path: string; page?: number } | null {
  const pageOf = (fragment: string) => {
    const n = Number(/#(?:.*&)?page=(\d+)/i.exec(fragment)?.[1]);
    return n > 0 ? { page: n } : {};
  };
  if (/^file:/i.test(href)) {
    const path = filePathOfHref(href);
    return path === null ? null : { path, ...pageOf(href) };
  }
  // Two letters or more before a colon is a scheme; one is a Windows drive.
  if (/^[a-z][a-z0-9+.-]+:/i.test(href) || /^(?:[\\/]{2}|#|\?)/.test(href)) return null;
  // Up to the first ".ext" that ends the address or is followed by #/?, so "C# notes.md" stays whole.
  const m = /^(.*?\.([A-Za-z0-9]{1,8}))(?=$|[?#])/.exec(href);
  if (!m || !looksLikeExtension(m[2])) return null;
  let path: string;
  try { path = decodeURIComponent(m[1]); } catch { return null; /* benign: a broken %xx names no file */ }
  if (path.includes('\0') || /^[\\/]{2}/.test(path)) return null;
  // "example.com/page.html" is a web address written without https://.
  if (!/^(?:[\\/.~]|[A-Za-z]:)/.test(path) && DOMAIN_FIRST_SEGMENT_RE.test(path.split(/[\\/]/, 1)[0])) return null;
  return { path, ...pageOf(href.slice(m[1].length)) };
}

const textOf = (node: Element | RootContent): string =>
  node.type === 'text' ? node.value : 'children' in node ? (node.children as RootContent[]).map(textOf).join('') : '';

/** Whether the label names a different file or address. Plain words claim nothing. */
function claimsAnother(label: string, path: string): boolean {
  const target = path.replace(/\\/g, '/');
  // Its own name is taken out whole first, or "02 heat islands.pdf, p. 5" reads as naming "islands.pdf".
  const name = target.slice(target.lastIndexOf('/') + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return label.replace(new RegExp(`(^|[\\s("'\`])${name}(?=$|[\\s)"'\`,;:.!?])`, 'g'), '$1').split(/\s+/).some((word) => {
    const bare = word.replace(/^[(`'"]+|[)`'",.;!?]+$/g, '').replace(/(?::\d+(?:[-:]\d+)?|#L?\d+(?:-L?\d+)?)$/i, '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (!/[/]|^[\w-]+(?:\.[\w-]+)*\.[a-z][a-z0-9]*$/i.test(bare)) return false;
    return bare !== target && !target.endsWith(`/${bare}`);
  });
}

/**
 * Turns a link to a file (`[name](file:///path)`, `[Alvarez 2019, p. 3](<Alvarez 2019.pdf#page=3>)`) into the usual
 * file chip (same host check), for chats only. Done here because react-markdown strips `file:` and drive-letter
 * addresses before our link component sees them, and allowing them would make a followable link.
 */
export const rehypeFileLinks: Plugin<[], Root> = () => (tree: Root) => {
  const walk = (parent: Parent) => {
    const children = parent.children as RootContent[];
    let out: RootContent[] | null = null; // only when a label is put before its link
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      const target = node.type === 'element' && node.tagName === 'a' && typeof node.properties?.href === 'string' ? fileLinkTarget(node.properties.href) : null;
      if (node.type === 'element' && target === null) walk(node);
      if (node.type === 'element' && target !== null) {
        const { path, page } = target;
        const label = textOf(node).trim();
        const name = path.split(/[\\/]/).pop();
        // The chip shows the file name; the writer's own words stay, underlined.
        const own = label === '' || label === name || label === path;
        // A label naming something else gets the real path beside it (phones have no hover).
        const misleading = !own && claimsAnother(label, path);
        node.tagName = 'filepath-token';
        node.properties = { 'data-path': path, 'data-raw': own || misleading ? path : label, ...(own ? {} : { 'data-in-code': 'true' }), ...(page ? { 'data-page': String(page) } : {}) };
        if (misleading) {
          node.children = [{ type: 'text', value: path }];
          out ??= children.slice(0, i);
          out.push({ type: 'text', value: `${label} ` });
        }
      }
      out?.push(node);
    }
    if (out) parent.children = out as typeof parent.children;
  };
  walk(tree);
};
