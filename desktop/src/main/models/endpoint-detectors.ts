// Detects Ollama / LM Studio on their default localhost ports. Detects only, never
// adds (ADR 007).
import type { DetectedEndpoint } from '../../shared/model-manager-types';
import type { ProviderConfig } from '../../shared/provider-types';

const PROBE_TIMEOUT_MS = 1_500; // localhost: slower means not running

export async function detectEndpoints(
  fetchImpl: typeof fetch,
  existingProviders: ProviderConfig[]
): Promise<DetectedEndpoint[]> {
  const stripSlash = (u: string) => u.replace(/\/+$/, '');
  const added = new Set(
    existingProviders
      .filter((p) => p.type === 'openai-compatible' && typeof p.baseUrl === 'string')
      .map((p) => stripSlash(p.baseUrl!))
  );
  const out: DetectedEndpoint[] = [];

  try {
    const res = await fetchImpl('http://localhost:11434/api/tags', {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.ok) {
      const json: any = await res.json();
      out.push({
        kind: 'ollama', label: 'Ollama (local)',
        baseUrl: 'http://localhost:11434/v1', // OpenAI-compatible surface
        modelCount: Array.isArray(json?.models) ? json.models.length : null,
        alreadyAdded: added.has('http://localhost:11434/v1'),
      });
    }
  } catch { /* not running */ }

  try {
    const res = await fetchImpl('http://localhost:1234/v1/models', {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (res.ok) {
      const json: any = await res.json();
      out.push({
        kind: 'lmstudio', label: 'LM Studio (local)',
        baseUrl: 'http://localhost:1234/v1',
        modelCount: Array.isArray(json?.data) ? json.data.length : null,
        alreadyAdded: added.has('http://localhost:1234/v1'),
      });
    }
  } catch { /* not running */ }

  return out;
}
