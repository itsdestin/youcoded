// Types for the MCP server registry (~/.youcoded/mcp.json), apart from the store.

/** 'stdio' spawns a child process; 'http' is Streamable HTTP. */
type McpTransport =
  | { type: 'stdio'; command: string; args?: string[]; cwd?: string }
  | { type: 'http'; url: string };

/** One server as persisted in mcp.json, which is SYNCED: no secret plaintext,
*  only refs into the machine-bound SecretsStore. */
export interface McpServerEntry {
  /** Sanitized (sanitizeServerId), unique, used verbatim in the tool name
   *  `mcp__{server}__{tool}` — must not contain '__'. */
  id: string;
  /** Human-readable display name shown in the UI. */
  label: string;
  /** Whether this server should be connected to / exposed as tools. */
  enabled: boolean;
  /** How to reach the server. */
  transport: McpTransport;
  /** Env var name -> secretRef, for stdio servers that need secret env vars
   *  (e.g. an API token) injected into the spawned process. */
  envRefs?: Record<string, string>;
  /** HTTP header name -> secretRef, for http servers that need a secret
   *  header (e.g. Authorization) injected into requests. */
  headerRefs?: Record<string, string>;
  /** Browser sign-in (OAuth). `secretRef` holds the tokens on the device that signed in; `at` changes on each
   *  sign-in so a pooled connection is replaced. */
  signIn?: { secretRef: string; at: string };
  /** 'marketplace' entries name their owning plugin in `plugin`. */
  origin: { kind: 'user' | 'marketplace' | 'adopted'; plugin?: string };
}

/** An entry with secretRefs decrypted. A ref that does not resolve is listed in
*  `missingSecrets` ("needs setup"), never thrown. */
export type ResolvedMcpServer = McpServerEntry & {
  /** Decrypted envRefs; missing entries are omitted. */
  env?: Record<string, string>;
  /** Decrypted headerRefs, keyed the same as headerRefs. */
  headers?: Record<string, string>;
  /** Names (the envRefs/headerRefs keys) of any secret that failed to
   *  resolve. Empty array means every secret resolved. */
  missingSecrets: string[];
  /** Saved credentials exist but could not be read. Retryable, not needs-setup;
   *  never connect or project partial env/headers while this is present. */
  credentialError?: string;
};
