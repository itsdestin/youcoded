// What the Connections screen (Settings → Assistant settings) sends and is told. A saved key or value NEVER
// appears in an answer: only whether it is set.

export type McpKind = 'web' | 'program';

export interface McpConnectionView {
  id: string;
  label: string;
  enabled: boolean;
  kind: McpKind;
  /** Web connections. Keys written into the address are shown as ••••. */
  address?: string;
  /** Program connections; secret-looking arguments are shown as ••••. */
  program?: string;
  args?: string[];
  /** Environment names, and whether each has a saved value on this computer. */
  env?: Array<{ name: string; set: boolean }>;
  /** 'missing': the connection wants a key that is not on this computer (added on another one). */
  key: 'none' | 'set' | 'missing';
  signedIn: boolean;
}

export interface McpList {
  connections: McpConnectionView[];
  /** Hand-written entries in the settings file that could not be read; saves leave them alone. */
  unreadable: number;
  /** This screen is the computer's own, so it may change program connections and sign in. */
  onThisComputer: boolean;
}

export interface McpCheck {
  state: 'connected' | 'needs-sign-in' | 'failed' | 'unchecked';
  tools: Array<{ name: string; description?: string }>;
  message?: string;
  details?: string;
}

export interface McpSaveInput {
  /** Absent for a new connection. */
  id?: string;
  label: string;
  kind: McpKind;
  address?: string;
  /** Typed key; empty keeps the saved one. */
  key?: string;
  removeKey?: boolean;
  program?: string;
  args?: string[];
  /** An empty value keeps what is saved under that name; a name left out is removed. */
  env?: Array<{ name: string; value: string }>;
}

export interface McpSignInStatus {
  state: 'idle' | 'waiting' | 'failed';
  id?: string;
  message?: string;
}

export interface McpChannelTypes {
  'mcp:list': { request: void; response: McpList };
  'mcp:check': { request: { id: string }; response: McpCheck };
  'mcp:save': { request: McpSaveInput; response: { id: string } };
  'mcp:set-enabled': { request: { id: string; enabled: boolean }; response: true };
  'mcp:remove': { request: { id: string }; response: true };
  'mcp:sign-in': { request: { id: string }; response: boolean };
  'mcp:cancel-sign-in': { request: void; response: boolean };
  'mcp:sign-out': { request: { id: string }; response: true };
  'mcp:sign-in-status': { request: void; response: McpSignInStatus };
}

export interface McpBridge {
  list: () => Promise<McpList>;
  check: (id: string) => Promise<McpCheck>;
  save: (input: McpSaveInput) => Promise<{ id: string }>;
  setEnabled: (id: string, enabled: boolean) => Promise<true>;
  remove: (id: string) => Promise<true>;
  signIn: (id: string) => Promise<boolean>;
  cancelSignIn: () => Promise<boolean>;
  signOut: (id: string) => Promise<true>;
  signInStatus: () => Promise<McpSignInStatus>;
}
