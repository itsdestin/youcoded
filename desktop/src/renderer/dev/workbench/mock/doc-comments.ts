import { seedDocComments } from '../fixtures/doc-comments';
import type { CommentAuthor, CommentSelector, PersistedComment } from '../../../../shared/doc-comments-types';

// Workbench fake: window.claude.docComments.

/** `window.claude.docComments` in the real store's wire shape, over a flat in-memory list keyed by path, so
 * doc-comments-store.ts runs unmodified. `empty` seeds nothing; other scenarios get fixtures/doc-comments.ts. */
export function createDocCommentsMock(empty: boolean) {
  let comments: PersistedComment[] = empty ? [] : seedDocComments();
  // `?docCommentsFail=<code>`: every `add` fails with that error code. `?fail=` cannot show a specific
  // error's wording (`describeError` does not recognize its message).
  const docCommentsFailCode = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('docCommentsFail') : null;
  // `?docCommentsDetached=1` adds a comment whose quote matches no fixture, so the real `resolveSelector`
  // marks it `detached`.
  const detachedDemo: PersistedComment[] = (typeof location !== 'undefined' && new URLSearchParams(location.search).get('docCommentsDetached'))
    ? [{
        id: 'demo-detached',
        path: 'docs/active/plans/2026-09-24-onboarding-redesign.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'This sentence was in the plan when the comment was left, but the plan moved on without it.', prefix: '', suffix: '', occurrence: 0 } },
        text: 'Is this still the plan, or did the rewrite drop it?',
        author: 'user',
        createdAt: Date.now() - 60 * 60 * 1000,
        replies: [],
        resolved: false,
        history: [],
      }]
    : [];
  if (detachedDemo.length) comments = [...comments, ...detachedDemo];
  const subs = new Set<(evt: { path: string; projectRoot?: string }) => void>();
  // `projectRoot` rides the push, as from the real watcher.
  const publish = (path: string, projectRoot?: string) => subs.forEach((cb) => cb({ path, projectRoot }));
  // Refcounted like doc-comments-watcher.ts so a contract test can assert it; nothing pushes unprompted.
  const watchRefs = new Map<string, number>();

  function findIndex(id: string): number { return comments.findIndex((c) => c.id === id); }

  return {
    list: async (path: string, _projectRoot?: string) => ({ ok: true, comments: comments.filter((c) => c.path === path) }),
    // The renderer mints and sends `id`.
    add: async (path: string, selector: CommentSelector, text: string, author: CommentAuthor, projectRoot?: string, id?: string) => {
      // Empty `text` is refused, as in ipc-handlers.ts.
      if (!text) return { ok: false, error: 'missing-field', field: 'text' };
      if (docCommentsFailCode) return { ok: false, error: docCommentsFailCode };
      const realId = id ?? `c-${Math.random().toString(36).slice(2, 10)}`;
      const comment: PersistedComment = { id: realId, path, selector, text, author, createdAt: Date.now(), replies: [], resolved: false, history: [] };
      comments = [...comments, comment];
      publish(path, projectRoot);
      return { ok: true, id: realId };
    },
    reply: async (path: string, id: string, text: string, author: CommentAuthor, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      const c = comments[idx];
      // Highest number + 1, so a deleted reply's id is never reused.
      const replyId = `${c.id}-r${Math.max(c.replies.length, ...c.replies.map((r: { id: string }) => Number.parseInt(r.id.slice(`${c.id}-r`.length), 10) || 0)) + 1}`;
      comments = comments.map((x, i) => (i === idx ? { ...c, replies: [...c.replies, { id: replyId, author, text, createdAt: Date.now() }] } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    resolve: async (path: string, id: string, by: CommentAuthor, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      const c = comments[idx];
      comments = comments.map((x, i) => (i === idx ? { ...c, resolved: true, history: [...c.history, { by, at: Date.now(), action: 'resolved' as const }] } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    reopen: async (path: string, id: string, by: CommentAuthor, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      const c = comments[idx];
      comments = comments.map((x, i) => (i === idx ? { ...c, resolved: false, history: [...c.history, { by, at: Date.now(), action: 'reopened' as const }] } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    move: async (path: string, id: string, newSelector: CommentSelector, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      comments = comments.map((x, i) => (i === idx ? { ...x, selector: newSelector } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    // Anyone may edit or delete, so no author check.
    edit: async (path: string, id: string, text: string, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      if (!text) return { ok: false, error: 'missing-field', field: 'text' };
      comments = comments.map((x, i) => (i === idx ? { ...x, text } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    editReply: async (path: string, id: string, replyId: string, text: string, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      if (!text) return { ok: false, error: 'missing-field', field: 'text' };
      const c = comments[idx];
      if (!c.replies.some((r) => r.id === replyId)) return { ok: false, error: 'comment-not-found' };
      comments = comments.map((x, i) => (i === idx ? { ...c, replies: c.replies.map((r) => (r.id === replyId ? { ...r, text } : r)) } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    delete: async (path: string, id: string, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      comments = comments.filter((_, i) => i !== idx);
      publish(path, projectRoot);
      return { ok: true };
    },
    deleteReply: async (path: string, id: string, replyId: string, projectRoot?: string) => {
      const idx = findIndex(id);
      if (idx === -1) return { ok: false, error: 'comment-not-found' };
      const c = comments[idx];
      if (!c.replies.some((r) => r.id === replyId)) return { ok: false, error: 'comment-not-found' };
      comments = comments.map((x, i) => (i === idx ? { ...c, replies: c.replies.filter((r) => r.id !== replyId) } : x));
      publish(path, projectRoot);
      return { ok: true };
    },
    watch: async (path: string, _projectRoot?: string) => {
      watchRefs.set(path, (watchRefs.get(path) ?? 0) + 1);
      return { ok: true };
    },
    unwatch: async (path: string, _projectRoot?: string) => {
      const n = (watchRefs.get(path) ?? 1) - 1;
      if (n <= 0) watchRefs.delete(path); else watchRefs.set(path, n);
      return { ok: true };
    },
    onChanged: (cb: (evt: { path: string; projectRoot?: string }) => void) => {
      subs.add(cb);
      return () => { subs.delete(cb); };
    },
  };
}
