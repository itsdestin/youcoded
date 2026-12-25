// Outside agents a YouCoded chat can hand a task to, over the Agent Client Protocol (agentclientprotocol.com).

/** Each launch command is the one the agent's own documentation gives (checked 2026-12-22):
 *  opencode.ai/docs/acp, hermes-agent docs (features/acp), geminicli.com/docs/cli/acp-mode, and the adapters
 *  agentclientprotocol/codex-acp and svkozak/pi-acp. Antigravity is left out: Google's terms (its own block). */
export const KNOWN_LINKED_AGENTS = [
  { id: 'opencode', name: 'OpenCode', command: 'opencode', args: ['acp'] },
  { id: 'hermes', name: 'Hermes', command: 'hermes', args: ['acp'] },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', args: ['--acp'] },
  { id: 'codex', name: 'Codex', command: 'codex-acp', args: [], adds: { to: 'codex', install: 'npm install -g @agentclientprotocol/codex-acp' } },
  { id: 'pi', name: 'Pi', command: 'pi-acp', args: [], adds: { to: 'pi', install: 'npm install -g pi-acp' } },
// `adds`: the command is a separate connector for the program `to`; `install` is the line its README gives.
] as const satisfies ReadonlyArray<{ id: string; name: string; command: string; args: readonly string[]; adds?: { to: string; install: string } }>;

/** A built-in's id is short; an added command's id IS the name the person gave it. */
export function linkedAgentName(id: string): string {
  return KNOWN_LINKED_AGENTS.find((a) => a.id === id)?.name ?? (id || 'another agent');
}

export interface LinkedAgentView {
  id: string;
  name: string;
  /** The words that start it, for the row. */
  command: string;
  enabled: boolean;
  /** Added with "Add a command" (can be removed). */
  custom: boolean;
  /** False = an added command whose program is not on this computer now, or a program missing its connector. */
  found: boolean;
  /** The program is here but its connector is not: what to get, and the command that gets it. */
  needs?: { piece: string; install: string };
}
export type LinkedAgentsWriteResult = { ok: true; agents: LinkedAgentView[] } | { ok: false; error: string };

/** The tool the model calls, and the row name of one step the outside agent takes (display only). */
export const LINKED_AGENT_TOOL = 'AskAgent';
export const LINKED_STEP_TOOL = 'AgentStep';

// The frame that marks an outside agent's words as data is for the model, not the reader.
export const stripAgentFrame = (text: string) => text.replace(/<untrusted-content source="outside agent">\n|\n<\/untrusted-content>/g, '');

// The card tells "the person stopped it" from a failure by this opening, so both sides build it here.
const STOPPED_PREFIX = 'Stopped before ';
export const linkedStoppedText = (name: string) => `${STOPPED_PREFIX}${name} finished.`;
export const isLinkedStopped = (error: string) => error.startsWith(STOPPED_PREFIX);

export interface LinkedAgentsChannelTypes {
  'linked-agents:list': { request: void; response: LinkedAgentView[] };
  'linked-agents:set-enabled': { request: { id: string; enabled: boolean }; response: LinkedAgentsWriteResult };
  'linked-agents:add': { request: { name: string; command: string }; response: LinkedAgentsWriteResult };
  'linked-agents:remove': { request: { id: string }; response: LinkedAgentsWriteResult };
}
/** window.claude.linkedAgents. The computer's own window only: adding a command is running a program there. */
export interface LinkedAgentsBridge {
  list: () => Promise<LinkedAgentView[]>;
  setEnabled: (id: string, enabled: boolean) => Promise<LinkedAgentsWriteResult>;
  add: (name: string, command: string) => Promise<LinkedAgentsWriteResult>;
  remove: (id: string) => Promise<LinkedAgentsWriteResult>;
}
