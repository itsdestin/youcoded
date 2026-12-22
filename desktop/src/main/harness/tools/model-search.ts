// ModelSearch — read-only lookup over the live model catalog, so a model can name a
// specific model id for a Task delegation. Attached alongside Task; reads public
// catalog metadata only, never keys or session state.
import { z } from 'zod';
import { defineTool } from './registry';
import type { ToolContext } from './types';
import { matchesQuery } from '../../../shared/text-match';

const inputSchema = z.object({
  query: z.string().describe(
    'Words to match against model ids and display names (case-insensitive, any order, '
    + 'punctuation-insensitive — "gpt 5.6" finds "gpt-5.6"). '
    + 'Use this to find the exact id of a specific model the user asked for — not for routine delegation.',
  ),
}).strict(); // .strict(): an unknown parameter is an error the model can fix, never silently dropped

const MAX_RESULTS = 20;
const MIN_QUERY_CHARS = 2;

const NO_CATALOG_TEXT = 'Model list is unavailable right now (catalog not loaded). '
  + 'Use the automatic Budget/Frontier tier, or explicitly request the conversation model.';

export const ModelSearchTool = defineTool<z.infer<typeof inputSchema>>({
  name: 'ModelSearch',
  description:
    'Look up available model ids by name, for delegating a Task to a SPECIFIC model. '
    + 'Only use this when the user asked for a particular model — routine delegation should '
    + 'use "budget" or "frontier" (the user\'s choices or safe provider defaults), or omit the model '
    + 'for the automatic Budget tier. Returns up to 20 matches, cheapest first, '
    + 'with id, display name, price per million tokens, and context length.',
  shortDescription: 'Find a specific model id, for delegating a Task to it by name (user-directed only).',
  inputSchema,
  moreHint: 'narrow the query',
  // Read-only: tool-name-only "always allowed", can never prompt.
  permissionSubject: () => undefined,
  async execute(args, ctx: ToolContext) {
    // The floor lives here because tests call this without driver-side parsing.
    const query = args.query.trim();
    if (query.length < MIN_QUERY_CHARS) {
      return { text: `Search query must be at least ${MIN_QUERY_CHARS} characters.`, isError: true };
    }

    const models = ctx.services?.models;
    const catalog = models ? await models.catalog() : null;
    if (!catalog) return { text: NO_CATALOG_TEXT, isError: true };

    // Word-by-word, punctuation-insensitive: "gpt 5.6" must find "gpt-5.6".
    const matches = catalog.filter((m) => matchesQuery(query, m.id, m.label));
    // Cheapest prompt price first; unpriced models last.
    const sorted = [...matches].sort((a, b) => (a.pricing?.in ?? Infinity) - (b.pricing?.in ?? Infinity));

    if (sorted.length === 0) {
      return { text: `No models match "${args.query}".` };
    }

    const shown = sorted.slice(0, MAX_RESULTS);
    const lines = shown.map((m) => {
      const price = m.pricing ? `in $${m.pricing.in}/M tok · out $${m.pricing.out}/M tok` : 'price unlisted';
      const ctxPart = m.contextLength != null ? `ctx ${m.contextLength}` : 'ctx unknown';
      return `${m.id} — ${m.label} · ${price} · ${ctxPart}`;
    });
    const footer = sorted.length > MAX_RESULTS ? `\n+${sorted.length - MAX_RESULTS} more — narrow the query` : '';
    return { text: lines.join('\n') + footer };
  },
});
