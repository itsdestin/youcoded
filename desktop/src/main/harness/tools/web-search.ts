// WebSearch: thin over the injected SearchService — ONE stable tool
// interface regardless of which backend answered. Result is a markdown string
// (the WebSearchView + collapsed header read input.query / a text response).
import { z } from 'zod';
import { defineTool } from './registry';
import { sliceHead } from './truncate';
import { SearchUnavailableError } from '../search/search-service';

const inputSchema = z.object({ query: z.string().min(1).describe('The search query') }).strict(); // .strict(): an unknown parameter is an error the model can fix, never silently dropped

export const WebSearchTool = defineTool<z.infer<typeof inputSchema>>({
  name: 'WebSearch',
  untrusted: 'WebSearch',
  description: 'Search the web. Returns titles, URLs, and snippets — use WebFetch to read a promising result in full. Use this whenever fresh or current information matters.',
  // Compact form for small local models.
  shortDescription: 'Search the web and return titles, URLs, and snippets for a query.',
  inputSchema,
  // For when the pipeline cap fires with no `bounds` (long titles or URLs).
  moreHint: 'narrow the query, or WebFetch a result to read it in full',
  permissionSubject: (args) => args.query,
  async execute(args, ctx) {
    if (!ctx.services?.search) {
      return { text: 'Web search is not wired for this session; this is a configuration error.', isError: true };
    }
    try {
      const { results, source } = await ctx.services.search.search(args.query, ctx.signal);
      // Untrusted web text in a numbered list: collapse whitespace so a title cannot
      // fabricate items or instruction lines.
      const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
      // Some backends return near-whole page bodies.
      const SNIPPET_CHARS = 500;
      const trim = (s: string) => (s.length > SNIPPET_CHARS ? `${sliceHead(s, SNIPPET_CHARS)}…` : s);
      // Dedup by URL. Only scheme and host are lowercased (paths are case-sensitive);
      // the first, best-ranked, wins.
      const key = (u: string) => {
        try {
          const parsed = new URL(u);
          const host = parsed.host.toLowerCase();
          const path = parsed.pathname.replace(/\/+$/, '') + parsed.search + parsed.hash;
          return `${host}${path}`;
        } catch {
          // Unparseable: dedup on the exact string; a throw would fail the call.
          return u;
        }
      };
      const seen = new Set<string>();
      const unique = results.filter((r) => {
        const k = key(r.url);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      const shown = unique.slice(0, 8);
      const lines = shown.map((r, i) =>
        `${i + 1}. **${clean(r.title)}**\n   ${clean(r.url)}${r.snippet ? `\n   ${trim(clean(r.snippet))}` : ''}`);
      return {
        text: `Web search results for "${args.query}" (via ${source}):\n\n${lines.join('\n\n')}`,
        bounds: unique.length > shown.length
          ? { shown: shown.length, total: unique.length, unit: 'results' as const, moreHint: 'narrow the query, or WebFetch a result to read it in full' }
          : undefined,
      };
    } catch (err: any) {
      if (err instanceof SearchUnavailableError) return { text: err.message, isError: true };
      throw err; // defineTool catch → actionable error / abort labeling
    }
  },
});
