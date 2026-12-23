// Which MCP servers are configured, in ~/.youcoded/mcp.json. That file is SYNCED
// across devices, so secret plaintext must never enter it: only a `secretRef`.
// Plaintext lives in SecretsStore (machine-bound); on another device the server
// shows as "needs setup" (missingSecrets).
import type { McpServerEntry, ResolvedMcpServer } from './types';

export type { McpServerEntry, ResolvedMcpServer };

// Structural interfaces so tests can inject fakes; only the methods used here.
export interface NativeHomeLike {
  readJson(rel: string): unknown | null;
  mutateJson(rel: string, mutate: (current: unknown | null) => unknown): Promise<void>;
}

export interface SecretsLike {
  set(plaintext: string, existingRef?: string): Promise<string>;
  get(ref: string): Promise<string | null>;
  delete(ref: string): Promise<void>;
  has(ref: string | undefined): boolean;
}

const FILE = 'mcp.json';

// '__' separates tool names (mcp__{server}__{tool}), so collapse it too.
export function sanitizeServerId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// The backstop at the write boundary, in case a caller skipped sanitizeServerId.
function assertSafeServerId(id: string): void {
  if (!id || id.includes('__')) {
    throw new Error(
      `Invalid MCP server id "${id}" — ids cannot be empty or contain "__" (reserved as the mcp__{server}__{tool} separator).`
    );
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// On-disk pointer shape, one per env/header name.
type WireRefs = Record<string, { secretRef?: unknown } | undefined>;

function wrapRefs(refs: Record<string, string> | undefined): WireRefs | undefined {
  if (!refs) return undefined;
  const out: WireRefs = {};
  for (const [name, ref] of Object.entries(refs)) out[name] = { secretRef: ref };
  return out;
}

// A hand-edited non-string secretRef never reaches SecretsStore. undefined, not {},
// so spreading adds no empty key.
function unwrapRefs(raw: unknown): Record<string, string> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(raw)) {
    const ref = isPlainObject(v) ? v.secretRef : undefined;
    if (typeof ref === 'string') out[name] = ref;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// The READ boundary for every consumer (mcp.json is hand-edited). Bad entries read
// as absent, never throw.
// SECURITY: an id that is empty or contains "__" is rejected: `a`+`b__c` and
// `a__b`+`c` give one tool name, so an "always allow" for one approves the other.
// SECURITY: build from KNOWN fields only, never spread `raw`: a hand-written
// `env`/`headers` would carry plaintext secrets from a synced file into use.
function fromStored(raw: unknown): McpServerEntry | null {
  if (!isPlainObject(raw) || typeof raw.id !== 'string') return null;
  if (raw.id.length === 0 || raw.id.includes('__')) return null;
  // A malformed transport would make McpManager throw and deny ALL servers.
  const t = raw.transport;
  if (!isPlainObject(t)) return null;
  if (t.type === 'stdio') {
    if (typeof t.command !== 'string') return null;
  } else if (t.type === 'http') {
    if (typeof t.url !== 'string') return null;
  } else return null;
  return {
    id: raw.id,
    label: raw.label as McpServerEntry['label'],
    enabled: raw.enabled as McpServerEntry['enabled'],
    transport: raw.transport as McpServerEntry['transport'],
    origin: raw.origin as McpServerEntry['origin'],
    envRefs: unwrapRefs(raw.envRefs),
    headerRefs: unwrapRefs(raw.headerRefs),
    signIn: isPlainObject(raw.signIn) && typeof raw.signIn.secretRef === 'string'
      ? { secretRef: raw.signIn.secretRef, at: String(raw.signIn.at ?? '') } : undefined,
  };
}

// The keys a save owns. Anything else a person wrote on an entry stays on it.
const OWNED_KEYS = ['id', 'label', 'enabled', 'transport', 'origin', 'envRefs', 'headerRefs', 'signIn'];

function toStored(entry: McpServerEntry, previous?: unknown): unknown {
  const kept = isPlainObject(previous)
    ? Object.fromEntries(Object.entries(previous).filter(([k]) => !OWNED_KEYS.includes(k))) : {};
  return {
    ...kept,
    ...entry,
    envRefs: wrapRefs(entry.envRefs),
    headerRefs: wrapRefs(entry.headerRefs),
  };
}

type McpFile = { servers?: unknown };

function refsOf(entry: McpServerEntry | undefined): string[] {
  if (!entry) return [];
  return [...Object.values(entry.envRefs ?? {}), ...Object.values(entry.headerRefs ?? {}),
    ...(entry.signIn ? [entry.signIn.secretRef] : [])];
}

export class McpRegistry {
  constructor(private home: NativeHomeLike, private secrets: SecretsLike) {}

  /** All configured servers, secrets unresolved. Wrong shapes read as empty. */
  list(): McpServerEntry[] {
    const data = this.home.readJson(FILE) as McpFile | null;
    const servers = data?.servers;
    if (!Array.isArray(servers)) return [];
    const out: McpServerEntry[] = [];
    // First id wins: a duplicate would reuse the first's connection and count its
    // budget twice.
    const seen = new Set<string>();
    for (const raw of servers) {
      const entry = fromStored(raw);
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
    return out;
  }

  /** Entries in the file that list() cannot read. They are never deleted by a save. */
  unreadable(): number {
    const data = this.home.readJson(FILE) as (McpFile & { mcpServers?: unknown }) | null;
    const bad = Array.isArray(data?.servers) ? data.servers.filter((s) => fromStored(s) === null).length : 0;
    // The form most websites print. Not read (its keys are in plain text, and this file is synced), but said.
    return bad + (isPlainObject(data?.mcpServers) ? Object.keys(data.mcpServers).length : 0);
  }

  /** One server with its secrets decrypted, or null if no such id is registered. */
  async resolve(id: string): Promise<ResolvedMcpServer | null> {
    const entry = this.list().find((s) => s.id === id);
    return entry ? this.resolveEntry(entry) : null;
  }

  /** Every enabled server, resolved. */
  async resolveAllEnabled(): Promise<ResolvedMcpServer[]> {
    const enabled = this.list().filter((s) => s.enabled);
    return Promise.all(enabled.map((s) => this.resolveEntry(s)));
  }

  private async resolveEntry(entry: McpServerEntry): Promise<ResolvedMcpServer> {
    const missingSecrets: string[] = [];
    try {
      const env = await this.decryptRefs(entry.envRefs, missingSecrets);
      const headers = await this.decryptRefs(entry.headerRefs, missingSecrets);
      return {
        ...entry,
        ...(env !== undefined ? { env } : {}),
        ...(headers !== undefined ? { headers } : {}),
        missingSecrets,
      };
    } catch (error) {
      // One locked key must not reject every server; a later resolve retries it.
      return {
        ...entry, missingSecrets,
        credentialError: error instanceof Error ? error.message : 'Could not read the saved sign-in details for this connection. Try again.',
      };
    }
  }

  // A ref that no longer resolves goes into `missing` instead of throwing: expected
  // on a device without the ciphertext.
  private async decryptRefs(
    refs: Record<string, string> | undefined,
    missing: string[]
  ): Promise<Record<string, string> | undefined> {
    if (!refs) return undefined;
    const out: Record<string, string> = {};
    for (const [name, ref] of Object.entries(refs)) {
      const value = await this.secrets.get(ref);
      if (value === null) {
        missing.push(name);
        continue;
      }
      out[name] = value;
    }
    return out;
  }

  /**
  * Insert or replace by id. Every other entry and key in the file is left as it was, including ones
  * that cannot be parsed (hand-written). Secrets this entry no longer points at are deleted. `secrets` is name -> plaintext (stdio: env vars, http:
  * headers), encrypted via SecretsStore BEFORE the file is touched; rotation reuses
  * the existing ref. Omitted envRefs/headerRefs keep what is stored.
  */
  async upsert(entry: McpServerEntry, secrets?: Record<string, string>): Promise<void> {
    assertSafeServerId(entry.id);

    const existing = this.list().find((s) => s.id === entry.id);
    let envRefs = entry.envRefs !== undefined ? { ...entry.envRefs } : existing?.envRefs ? { ...existing.envRefs } : undefined;
    let headerRefs = entry.headerRefs !== undefined ? { ...entry.headerRefs } : existing?.headerRefs ? { ...existing.headerRefs } : undefined;

    if (secrets) {
      const isHttp = entry.transport.type === 'http';
      for (const [name, plaintext] of Object.entries(secrets)) {
        const existingRef = isHttp ? headerRefs?.[name] : envRefs?.[name];
        const ref = await this.secrets.set(plaintext, existingRef);
        if (isHttp) headerRefs = { ...headerRefs, [name]: ref };
        else envRefs = { ...envRefs, [name]: ref };
      }
    }

    const finalEntry: McpServerEntry = {
      ...entry,
      ...(envRefs !== undefined ? { envRefs } : {}),
      ...(headerRefs !== undefined ? { headerRefs } : {}),
    };

    await this.home.mutateJson(FILE, (cur) => {
      // A garbage file heals to an empty list on write.
      const data = isPlainObject(cur) ? cur : {};
      const list: unknown[] = Array.isArray(data.servers) ? [...data.servers] : [];
      const idx = list.findIndex((s) => fromStored(s)?.id === finalEntry.id);
      if (idx >= 0) list[idx] = toStored(finalEntry, list[idx]);
      else list.push(toStored(finalEntry));
      return { ...data, servers: list };
    });

    // After the write, so a failed save never leaves the file pointing at a deleted secret.
    const stillUsed = new Set(refsOf(finalEntry));
    for (const ref of refsOf(existing)) if (!stillUsed.has(ref)) await this.secrets.delete(ref);
  }

  /** Deletes the secret ciphertext FIRST: a crash then leaves a harmless dangling
  *  pointer, not an unfindable blob. */
  async remove(id: string): Promise<void> {
    for (const ref of refsOf(this.list().find((s) => s.id === id))) await this.secrets.delete(ref);
    await this.home.mutateJson(FILE, (cur) => {
      const data = isPlainObject(cur) ? cur : {};
      const list: unknown[] = Array.isArray(data.servers) ? data.servers : [];
      return { ...data, servers: list.filter((s) => fromStored(s)?.id !== id) };
    });
  }
}
