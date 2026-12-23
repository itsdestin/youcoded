// What the app last learned about THIS profile's OpenRouter key, so "Connected" means verified,
// not just saved. No Electron imports (the phone runs it). Stored per PROFILE, never in the
// shared providers.json: the key is per-profile.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderHealth } from '../../shared/provider-types';
import { atomicWriteSync } from '../atomic-write';

const FILE = 'provider-health.json';
const CHECK_TIMEOUT_MS = 10_000;
/** The Connect dialog checks, then saves: the save adopts a check this fresh. */
const PENDING_TTL_MS = 60_000;

export type HealthReason = NonNullable<ProviderHealth['reason']>;

/** `ok` is true only for a verified key. */
export interface KeyCheckResult {
  ok: boolean;
  message: string;
  verdict: ProviderHealth['verdict'];
  reason?: HealthReason;
  expiresAt?: string;
}

/** Shown to the user exactly as written. */
const MESSAGES: Record<HealthReason | 'verified' | 'unchecked', string> = {
  verified: 'Connected.',
  'openrouter-key-rejected': "OpenRouter didn't accept this key. Check that you copied all of it.",
  'openrouter-key-expired': 'This OpenRouter key has expired. Create a new key on OpenRouter.',
  'openrouter-forbidden': 'OpenRouter refused this key.',
  'openrouter-wrong-key-type': "That's an account-management key, which can't run models. Create a regular API key on OpenRouter.",
  unchecked: "OpenRouter couldn't be reached to check the key.",
};

/** errorCode picks the error card's button. No statusCode/status/code fields: the AI SDK and
 *  withRetry act on them, and describeProviderError would append "(provider error N)". */
export class ProviderAccountError extends Error {
  constructor(message: string, readonly errorCode: string, readonly providerMessage?: string) {
    super(message);
    this.name = 'ProviderAccountError';
  }
}

interface StoredRecord { fingerprint: string; health: ProviderHealth }
interface HealthFile { v: 1; records: Record<string, StoredRecord> }

/** Tells two keys apart without being able to recover one. */
function keyFingerprint(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export interface OpenRouterHealthDeps {
  /** The profile's userData folder. */
  dir: string;
  fetch?: typeof fetch;
  now?: () => number;
}

export class OpenRouterHealth {
  private readonly file: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private records: Record<string, StoredRecord> | null = null;
  // Counts key replacements/removals per ref so an in-flight check can tell its key is stale.
  private keyEpoch = new Map<string, number>();
  /** The fingerprint each ref holds since it was last written; '' once removed. */
  private current = new Map<string, string>();
  /** Checks of keys not yet saved, by fingerprint. */
  private pending = new Map<string, { health: ProviderHealth; at: number }>();

  constructor(deps: OpenRouterHealthDeps) {
    this.file = join(deps.dir, FILE);
    this.fetchImpl = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
  }

  private load(): Record<string, StoredRecord> {
    if (this.records) return this.records;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as HealthFile;
      this.records = parsed?.v === 1 && parsed.records && typeof parsed.records === 'object' ? parsed.records : {};
    } catch {
      // Missing or unreadable: no verdicts yet.
      this.records = {};
    }
    return this.records;
  }

  private save(): void {
    const records = this.load();
    try {
      atomicWriteSync(this.file, JSON.stringify({ v: 1, records } satisfies HealthFile));
    } catch {
      // Still right in memory; the next launch just checks again.
    }
  }

  /** Never decrypts: the provider list and launch check call this. */
  get(ref: string | undefined): ProviderHealth | undefined {
    if (!ref) return undefined;
    return this.load()[ref]?.health;
  }

  record(ref: string, key: string, health: ProviderHealth): void {
    this.load()[ref] = { fingerprint: keyFingerprint(key), health };
    this.save();
  }

  /** For models-list checks (direct keys, custom endpoints). An unreachable check never
   *  overwrites a real answer. */
  recordCheck(ref: string, key: string, verdict: ProviderHealth['verdict']): void {
    const prior = this.get(ref);
    if (verdict === 'unchecked' && prior && prior.verdict !== 'unchecked') return;
    this.record(ref, key, { verdict, checkedAt: this.now() });
  }

  /** True once another key was saved under this ref, or the key was removed: answers about `key` no longer
   *  say anything. Saving the same key again is not a replacement. */
  isReplaced(ref: string, key: string): boolean {
    const now = this.current.get(ref);
    return now !== undefined && now !== keyFingerprint(key);
  }

  /** On setKey: drop the old verdict, adopt a just-made check of the NEW key. */
  adoptOrClear(ref: string, key: string): void {
    // Tells an in-flight check of the old key to drop its result.
    this.keyEpoch.set(ref, (this.keyEpoch.get(ref) ?? 0) + 1);
    const fp = keyFingerprint(key);
    this.current.set(ref, fp);
    const hit = this.pending.get(fp);
    this.pending.delete(fp);
    if (hit && this.now() - hit.at <= PENDING_TTL_MS) {
      this.load()[ref] = { fingerprint: fp, health: hit.health };
    } else {
      delete this.load()[ref];
    }
    this.save();
  }

  /** The key was removed. */
  clear(ref: string): void {
    this.current.set(ref, '');
    this.keyEpoch.set(ref, (this.keyEpoch.get(ref) ?? 0) + 1); // as in adoptOrClear
    if (!(ref in this.load())) return;
    delete this.load()[ref];
    this.save();
  }

  /** After a 401 in a chat turn. "Expired" only if a recorded expiry date has passed: a 401
   *  alone cannot tell expired from deleted. */
  recordTurnRejection(ref: string, key: string): HealthReason {
    const prior = this.get(ref);
    const reason: HealthReason = prior?.expiresAt && Date.parse(prior.expiresAt) <= this.now()
      ? 'openrouter-key-expired' : 'openrouter-key-rejected';
    this.record(ref, key, { verdict: 'rejected', reason, expiresAt: prior?.expiresAt, checkedAt: this.now() });
    return reason;
  }

  /** GET /key; never throws. Without `ref` the key is not saved yet: held for adoptOrClear. */
  async check(baseUrl: string, key: string, ref?: string): Promise<KeyCheckResult> {
    const prior = ref ? this.get(ref) : undefined;
    const epochBefore = ref ? (this.keyEpoch.get(ref) ?? 0) : 0;
    const result = await this.ask(baseUrl, key, prior);
    const health: ProviderHealth = {
      verdict: result.verdict,
      ...(result.reason ? { reason: result.reason } : {}),
      // Keep a known expiry, so a later 401 can still be worded "expired".
      ...((result.expiresAt ?? prior?.expiresAt) ? { expiresAt: result.expiresAt ?? prior?.expiresAt } : {}),
      checkedAt: this.now(),
    };
    if (ref) {
      // The key changed while we waited: this verdict is for the old one.
      if ((this.keyEpoch.get(ref) ?? 0) !== epochBefore) return result;
      // An unreachable check never overwrites a real answer.
      if (!(result.verdict === 'unchecked' && prior && prior.verdict !== 'unchecked')) this.record(ref, key, health);
    } else {
      this.pending.set(keyFingerprint(key), { health, at: this.now() });
    }
    return result;
  }

  private async ask(baseUrl: string, key: string, prior: ProviderHealth | undefined): Promise<KeyCheckResult> {
    const out = (verdict: KeyCheckResult['verdict'], reason?: HealthReason, expiresAt?: string): KeyCheckResult => ({
      ok: verdict === 'verified',
      verdict,
      message: MESSAGES[reason ?? verdict as 'verified' | 'unchecked'],
      ...(reason ? { reason } : {}),
      ...(expiresAt ? { expiresAt } : {}),
    });
    let res: Response;
    try {
      res = await this.fetchImpl(`${baseUrl.replace(/\/+$/, '')}/key`, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
    } catch {
      return out('unchecked');
    }
    if (res.status === 401) {
      const expired = prior?.expiresAt && Date.parse(prior.expiresAt) <= this.now();
      return out('rejected', expired ? 'openrouter-key-expired' : 'openrouter-key-rejected');
    }
    if (res.status === 403) return out('rejected', 'openrouter-forbidden');
    if (!res.ok) return out('unchecked'); // 5xx, 404 from a proxy without /key, …
    let data: any;
    try { data = (await res.json())?.data; } catch { return out('unchecked'); }
    // A proxy answering 200 with something else entirely is not proof.
    if (!data || typeof data !== 'object') return out('unchecked');
    if (data.is_management_key === true || data.is_provisioning_key === true) {
      return out('rejected', 'openrouter-wrong-key-type');
    }
    const expiresAt = typeof data.expires_at === 'string' ? data.expires_at : undefined;
    return out('verified', undefined, expiresAt);
  }
}

/** Chat-turn fetch for OpenRouter. A 401 marks the saved key rejected; 402 and 403 are about
 *  THIS request, so they store nothing. All three end the turn with a plain error. */
export function openRouterTurnFetch(
  base: typeof fetch,
  onRejected: () => HealthReason,
): typeof fetch {
  return (async (input: any, init?: any) => {
    const res = await base(input, init);
    if (res.status !== 401 && res.status !== 402 && res.status !== 403) return res;
    let providerMessage: string | undefined;
    try {
      const body = await res.clone().json();
      // Credit held by requests still running frees itself: a short wait works, so hand back a busy answer for
      // the normal retry ladder (media/providers/common.ts reads the same field).
      if (res.status === 402 && body?.error?.metadata?.limit_source === 'openrouter_in_flight_budget') {
        return new Response(res.body, { status: 429, headers: res.headers });
      }
      const m = body?.error?.message ?? body?.message;
      if (typeof m === 'string' && m.trim()) providerMessage = m.trim();
    } catch { /* non-JSON body: no provider sentence to quote */ }
    if (res.status === 401) {
      const reason = onRejected();
      throw new ProviderAccountError(
        reason === 'openrouter-key-expired' ? 'Your OpenRouter key has expired.' : "OpenRouter didn't accept your API key.",
        reason, providerMessage,
      );
    }
    if (res.status === 402) {
      // "for this reply", never "you're out of credit": OpenRouter also answers
      // 402 when money is left but less than the reply it reserves for.
      throw new ProviderAccountError("There isn't enough OpenRouter credit left for this reply.", 'openrouter-credit-short', providerMessage);
    }
    throw new ProviderAccountError(
      providerMessage ? `OpenRouter refused this request. OpenRouter said: “${providerMessage}”` : 'OpenRouter refused this request.',
      'openrouter-request-refused', providerMessage,
    );
  }) as typeof fetch;
}
