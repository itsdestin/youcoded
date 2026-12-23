// Exa search backend, the keyless default of the WebSearch chain. Shape pinned by
// tests/fixtures/search/*.
//   - https://mcp.exa.ai/mcp is stateless JSON-RPC: a bare tools/call works with
//     no initialize handshake. Body is SSE-framed or plain JSON.
//   - result.content[0].text is PLAIN TEXT: records separated by "\n\n---\n\n",
//     with Title:, URL:, Published:, Author:, Highlights:.
//   - A tool failure is HTTP 200 with result.isError; a JSON-RPC failure is { error }.
//   - An optional key rides on the URL as ?exaApiKey=.
import { SearchBackend, SearchBackendError, SearchResult } from './types';

const ENDPOINT = 'https://mcp.exa.ai/mcp';
const HOST = 'mcp.exa.ai';
const MAX_RESULTS = 8;

// An SSE stream can carry several events (notifications before the result), so
// parse each event separately and keep the LAST one with `result` or `error`.
function parseBody(text: string): any {
  const t = text.trim();
  if (t.startsWith('{') || t.startsWith('[')) return JSON.parse(t);
  let selected: any = null;
  for (const event of t.split(/\r?\n\r?\n/)) {
    // SSE: join data: lines with "\n", strip one leading space; don't trim.
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    let parsed: any;
    try { parsed = JSON.parse(data); } catch { continue; } // not JSON — skip this frame
    if (parsed && (Object.prototype.hasOwnProperty.call(parsed, 'result') || Object.prototype.hasOwnProperty.call(parsed, 'error'))) {
      selected = parsed; // keep the last response frame in the stream
    }
  }
  if (selected === null) throw new Error('no JSON-RPC response frame found in the SSE stream');
  return selected;
}

// Scrape Title, URL and Highlights from the plain-text block.
function parseRecords(text: string): SearchResult[] {
  const results: SearchResult[] = [];
  // Records are separated by a "---" divider line (tolerate surrounding space).
  for (const block of text.split(/\n\s*---\s*\n/)) {
    const title = block.match(/^\s*Title:\s*(.*)$/m)?.[1]?.trim();
    const url = block.match(/^\s*URL:\s*(.*)$/m)?.[1]?.trim();
    // A record with no http(s) URL is not a result.
    if (!url || !/^https?:/i.test(url)) continue;
    // The snippet may be absent or span lines.
    const highlights = block.match(/^\s*Highlights:\s*\n([\s\S]*)$/m)?.[1]?.trim();
    results.push({ title: title || url, url, ...(highlights ? { snippet: highlights } : {}) });
    if (results.length >= MAX_RESULTS) break;
  }
  return results;
}

export const exaBackend: SearchBackend = {
  id: 'exa',
  async search(query, { key, signal, fetchImpl = fetch }) {
    // The key (if any) is a URL query param, not a header.
    const url = key ? `${ENDPOINT}?exaApiKey=${encodeURIComponent(key)}` : ENDPOINT;
    const requestBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'web_search_exa', arguments: { query, numResults: MAX_RESULTS } },
    });

    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: requestBody,
        signal,
      });
    } catch (err) {
      // NEVER swallow an abort.
      if (signal.aborted) throw err;
      throw new SearchBackendError(`Could not reach ${HOST} — check the network connection.`);
    }

    if (!res.ok) throw new SearchBackendError(`Exa answered HTTP ${res.status}.`);

    let body: any;
    try {
      // res.text() is inside the try: a cancel during the body read must stay an abort.
      body = parseBody(await res.text());
    } catch (err) {
      if (signal.aborted || (err as { name?: string })?.name === 'AbortError') throw err;
      throw new SearchBackendError('Exa returned a response this app could not parse.');
    }

    // JSON-RPC-level failure: surface the server's own message verbatim.
    if (body?.error) throw new SearchBackendError(String(body.error.message ?? 'Exa reported a JSON-RPC error.'));
    // Tool-level failure: still HTTP 200, message lives in the text content.
    if (body?.result?.isError) {
      const detail = body.result.content?.[0]?.text;
      throw new SearchBackendError(detail ? String(detail) : 'Exa reported a tool-level error.');
    }

    const text = body?.result?.content?.[0]?.text;
    if (typeof text !== 'string') {
      throw new SearchBackendError("Exa's result format changed — the parser needs updating.", true);
    }
    return parseRecords(text);
  },
};
