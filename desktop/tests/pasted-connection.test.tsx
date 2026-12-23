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
