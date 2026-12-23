import type { Plugin } from 'unified';
import type { Root, Element, Parent, RootContent } from 'hast';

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

const textOf = (node: Element | RootContent): string =>
  node.type === 'text' ? node.value : 'children' in node ? (node.children as RootContent[]).map(textOf).join('') : '';

/** Whether the label names a different file or address. Plain words claim nothing. */
function claimsAnother(label: string, path: string): boolean {
  const target = path.replace(/\\/g, '/');
  return label.split(/\s+/).some((word) => {
    const bare = word.replace(/^[(`'"]+|[)`'",.;!?]+$/g, '').replace(/(?::\d+(?:[-:]\d+)?|#L?\d+(?:-L?\d+)?)$/i, '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (!/[/]|^[\w-]+(?:\.[\w-]+)*\.[a-z][a-z0-9]*$/i.test(bare)) return false;
    return bare !== target && !target.endsWith(`/${bare}`);
  });
}

/**
 * Turns `[name](file:///path)` into the usual file chip (same host check), for chats only.
 * Antigravity links files this way. Done here because react-markdown strips the address before
 * our link component sees it, and allowing `file:` would make a followable link.
 */
export const rehypeFileLinks: Plugin<[], Root> = () => (tree: Root) => {
  const walk = (parent: Parent) => {
    const children = parent.children as RootContent[];
    let out: RootContent[] | null = null; // only when a label is put before its link
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      const path = node.type === 'element' && node.tagName === 'a' && typeof node.properties?.href === 'string' ? filePathOfHref(node.properties.href) : null;
      if (node.type === 'element' && path === null) walk(node);
      if (node.type === 'element' && path !== null) {
        const label = textOf(node).trim();
        const name = path.split(/[\\/]/).pop();
        // The chip shows the file name; the writer's own words stay, underlined.
        const own = label === '' || label === name || label === path;
        // A label naming something else gets the real path beside it (phones have no hover).
        const misleading = !own && claimsAnother(label, path);
        node.tagName = 'filepath-token';
        node.properties = { 'data-path': path, 'data-raw': own || misleading ? path : label, ...(own ? {} : { 'data-in-code': 'true' }) };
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
