import type { McpCheck, McpConnectionView, McpSaveInput, McpSignInStatus } from '../../../../shared/mcp-types';
import type { MockStore } from '../mock-store';

// Workbench fake: tool connections (Settings → Assistant settings → Connections).
// `?connections=empty` for none, `?connections=remote` for a phone's view of the computer.

const tool = (name: string, description: string) => ({ name, description });

export function createConnectionsMock(store: MockStore, activeScenario: string) {
  const pin = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('connections') : null;
  const empty = pin === 'empty' || activeScenario === 'empty';
  const rows: McpConnectionView[] = empty ? [] : [
    { id: 'weather', label: 'Weather', enabled: true, kind: 'web', address: 'https://mcp.weather.example/mcp', key: 'set', signedIn: false },
    { id: 'calendar', label: 'Family calendar', enabled: true, kind: 'web', address: 'https://calendar.example.com/mcp', key: 'none', signedIn: false },
    { id: 'recipes', label: 'Recipe box', enabled: true, kind: 'web', address: 'https://recipes.example.net/mcp', key: 'none', signedIn: false },
    { id: 'files', label: 'Photo library', enabled: false, kind: 'program', program: 'npx', args: ['-y', '@example/photo-server'], env: [{ name: 'PHOTOS_TOKEN', set: true }], key: 'none', signedIn: false },
  ];
  const checks: Record<string, McpCheck> = {
    weather: { state: 'connected', tools: [tool('current_conditions', 'The weather now for a place.'), tool('forecast', 'The next seven days for a place.'), tool('severe_alerts', 'Warnings in effect near a place.')] },
    calendar: { state: 'needs-sign-in', tools: [] },
    recipes: { state: 'failed', tools: [], message: "Couldn't connect to recipes.example.net.", details: 'fetch failed: getaddrinfo ENOTFOUND recipes.example.net' },
  };
  let signIn: McpSignInStatus = { state: 'idle' };
  const refuse = () => { if (store.refuseWrites) throw new Error('refused'); };
  const change = (id: string, patch: Partial<McpConnectionView>) => {
    const i = rows.findIndex((r) => r.id === id);
    if (i >= 0) rows[i] = { ...rows[i], ...patch };
  };

  return {
    list: async () => ({ connections: rows.map((r) => ({ ...r })), unreadable: 0, onThisComputer: pin !== 'remote' }),
    check: async (id: string): Promise<McpCheck> => checks[id] ?? { state: 'connected', tools: [tool('search', 'Search this service.')] },
    save: async (input: McpSaveInput) => {
      refuse();
      const id = input.id ?? (input.label || 'connection').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const row: McpConnectionView = {
        id, label: input.label || input.address || input.program || id, enabled: true, kind: input.kind,
        ...(input.kind === 'web' ? { address: input.address } : { program: input.program, args: input.args }),
        key: input.key ? 'set' : 'none', signedIn: false,
      };
      if (rows.some((r) => r.id === id)) change(id, row); else rows.push(row);
      return { id };
    },
    setEnabled: async (id: string, enabled: boolean) => { refuse(); change(id, { enabled }); return true as const; },
    remove: async (id: string) => { refuse(); const i = rows.findIndex((r) => r.id === id); if (i >= 0) rows.splice(i, 1); return true as const; },
    signIn: async (id: string) => {
      refuse();
      signIn = { state: 'waiting', id };
      setTimeout(() => {
        signIn = { state: 'idle' };
        change(id, { signedIn: true });
        checks[id] = { state: 'connected', tools: [tool('list_events', 'What is on the calendar.')] };
      }, 2500);
      return true;
    },
    cancelSignIn: async () => { signIn = { state: 'idle' }; return true; },
    signOut: async (id: string) => { refuse(); change(id, { signedIn: false }); checks[id] = { state: 'needs-sign-in', tools: [] }; return true as const; },
    signInStatus: async () => signIn,
  };
}
