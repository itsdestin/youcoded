import { describe, expect, it } from 'vitest';
import { parsePastedConnection } from '../src/renderer/components/connections/pasted-connection';
import { connectionChange, isConnectionsFileWrite } from '../src/renderer/components/connections/McpFileChange';
import { McpRegistry } from '../src/main/harness/mcp/mcp-registry';

describe('the snippet a website gives you fills the form', () => {
  const snippet = '{"mcpServers": {"weather": {"command": "npx", "args": ["-y", "@ex/weather"], "env": {"API_KEY": "abc"}}}}';
  const expected = { label: 'weather', program: 'npx', args: ['-y', '@ex/weather'], env: [{ name: 'API_KEY', value: 'abc' }], more: 0 };
  it.each([snippet, snippet.slice(1, -1), '```json\n' + snippet + '\n```'])('reads %j', (text) => {
    expect(parsePastedConnection(text)).toEqual(expected);
  });
  it('reads a command line and a web entry, and counts the others', () => {
    expect(parsePastedConnection('$ npx -y "@ex/files" \\\n  "/a b"')).toMatchObject({ program: 'npx', args: ['-y', '@ex/files', '/a b'] });
    expect(parsePastedConnection('{"mcpServers":{"a":{"url":"https://a.dev/mcp","headers":{"Authorization":"Bearer k"}},"b":{"command":"x"},}}'))
      .toMatchObject({ label: 'a', address: 'https://a.dev/mcp', key: 'k', more: 1 });
  });
  it('reads the "claude mcp add" line a connection page gives', () => {
    expect(parsePastedConnection('claude mcp add weather -s user -e API_KEY=abc -e NOTE="two words" -- npx -y @ex/weather --fast'))
      .toEqual({ label: 'weather', program: 'npx', args: ['-y', '@ex/weather', '--fast'], env: [{ name: 'API_KEY', value: 'abc' }, { name: 'NOTE', value: 'two words' }], more: 0 });
    expect(parsePastedConnection('$ claude mcp add files npx -y @ex/files /home')).toMatchObject({ label: 'files', program: 'npx', args: ['-y', '@ex/files', '/home'] });
    expect(parsePastedConnection('claude mcp add --transport http notion https://mcp.ex.dev/mcp --header "Authorization: Bearer k"'))
      .toEqual({ label: 'notion', address: 'https://mcp.ex.dev/mcp', key: 'k', more: 0 });
    expect(parsePastedConnection('claude mcp add weather')).toBeNull();
  });
  it.each(['https://example.com/mcp', 'Weather', 'node', 'hello there', '{"a": 1}'])('leaves %j alone', (text) => {
    expect(parsePastedConnection(text)).toBeNull();
  });
});

describe('a settings file in the websites\' form', () => {
  const home = (data: unknown) => ({ readJson: () => data, mutateJson: async () => {} });
  it('is reported, not read as "no connections"', () => {
    const r = new McpRegistry(home({ mcpServers: { a: { command: 'x' }, b: { command: 'y' } } }), {} as never);
    expect(r.list()).toEqual([]);
    expect(r.unreadable()).toBe(2);
  });
});

describe('the permission card for the connections file says what a Yes does', () => {
  const current = [{ id: 'weather', label: 'Weather' }];
  it('names the connections lost to a file in the wrong form', () => {
    expect(connectionChange(current, '{"mcpServers":{}}')).toBe('The new file is not in the form YouCoded reads, so you would lose Weather.');
  });
  it('names what is added and removed', () => {
    expect(connectionChange(current, '{"servers":[{"id":"files","label":"Files"}]}')).toBe('Adds Files. Removes Weather.');
  });
  it('is shown for that file only', () => {
    expect(isConnectionsFileWrite({ toolName: 'Write', input: { file_path: '/home/a/.youcoded/mcp.json' } })).toBe(true);
    expect(isConnectionsFileWrite({ toolName: 'Write', input: { file_path: '/home/a/project/mcp.json' } })).toBe(false);
  });
});

describe('nothing in a pasted setup is lost without a word', () => {
  it('names the headers the form cannot hold', () => {
    const found = parsePastedConnection('{"url":"https://x.test/mcp","headers":{"X-API-Key":"k","Authorization":"Bearer t"}}');
    expect(found).toMatchObject({ key: 't', leftOut: ['X-API-Key'] });
  });
  it('keeps a comma before a bracket inside a value', () => {
    expect(parsePastedConnection('{"command":"npx","args":["a,}"]}')?.args).toEqual(['a,}']);
  });
});

describe('a change to the connections file', () => {
  it('does not read as only an addition when others are kept and may change', () => {
    const next = JSON.stringify({ servers: [{ id: 'a', label: 'GitHub' }, { id: 'b', label: 'Weather' }] });
    expect(connectionChange([{ id: 'a', label: 'GitHub' }], next)).toBe('Adds Weather. The settings of the others may change.');
    expect(connectionChange([], next)).toBe('Adds GitHub, Weather.');
  });
});
