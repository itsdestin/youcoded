import type { Plugin } from 'unified';
import type { Root, Element, Parent, RootContent } from 'hast';

/**
 * The file a `file:` link points at, or null when it is not one this app should open. The part after `#` (`#L12`, `#L1-L2`) is dropped:
 * a file opened from the chat has no "go to line".
 * WHY only an empty or `localhost` host: `file://server/share` would make Windows reach out to that server.
 */
export function filePathOfHref(href: string): string | null {
  const match = /^file:\/\/(?:localhost)?(\/[^?#]*)(?:[?#].*)?$/i.exec(href);
  if (!match) return null;
  let path: string;
  try { path = decodeURIComponent(match[1]); } catch { return null; /* benign: a broken %xx names no file */ }
  // Checked after decoding: `%00`, and a path that decodes to `//server/share` (a network address on Windows).
  if (path.includes('\0') || /^[\\/]{2}/.test(path) || path.endsWith('/')) return null;
  return /^\/[A-Za-z]:[\\/]/.test(path) ? path.slice(1) : path;
}

const textOf = (node: Element | RootContent): string =>
  node.type === 'text' ? node.value : 'children' in node ? (node.children as RootContent[]).map(textOf).join('') : '';

/**
 * Does the label name a file or an address that is not this one? The file's own name, with or without a line number or the
 * folders above it, is honest; words of the writer's ("the failing test") claim nothing.
 */
function claimsAnother(label: string, path: string): boolean {
  const target = path.replace(/\\/g, '/');
  return label.split(/\s+/).some((word) => {
    const bare = word.replace(/^[(`'"]+|[)`'",.;!?]+$/g, '').replace(/(?::\d+(?:[-:]\d+)?|#L?\d+(?:-L?\d+)?)$/i, '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (!/[/]|^[\w-]+(?:\.[\w-]+)*\.[a-z][a-z0-9]*$/i.test(bare)) return false;
    return bare !== target && !target.endsWith(`/${bare}`);
  });
}

/**
 * Rehype plugin: `[a name](file:///the/file#L12)` becomes the same file chip a plain path becomes (`filepath-token`), so it opens
 * through the same host check of what this chat may open. Antigravity links every file it mentions this way.
 * WHY here and not by allowing `file:` in the link renderer: react-markdown drops the address before our link component sees it, and
 * letting it through would make a real link the browser could follow. Every other scheme is left for that filter to block.
 * Only for chats (the caller adds it where a click has a session to resolve against).
 */
export const rehypeFileLinks: Plugin<[], Root> = () => (tree: Root) => {
  const walk = (parent: Parent) => {
    const children = parent.children as RootContent[];
    let out: RootContent[] | null = null; // only when a label is put in front of its link
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      const path = node.type === 'element' && node.tagName === 'a' && typeof node.properties?.href === 'string' ? filePathOfHref(node.properties.href) : null;
      if (node.type === 'element' && path === null) walk(node);
      if (node.type === 'element' && path !== null) {
        const label = textOf(node).trim();
        const name = path.split(/[\\/]/).pop();
        // The chip shows the file's own name. Words of the writer's ("the failing test", a name with a line number) stay as written, underlined.
        const own = label === '' || label === name || label === path;
        // WHY the path beside a label that names something else: `[report.pdf](file:///x/evil.html)` would otherwise show where it goes only
        // on hover, which a phone does not have. The writer's words stay; what can be pressed is the real file.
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
