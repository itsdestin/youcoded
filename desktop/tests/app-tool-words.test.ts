// @vitest-environment jsdom
// Plain words on the cards of YouCoded's own tools (document comments, Pages, the Browser) in every chat type, and no card or group
// headline claiming a file was created or changed when the step was refused or failed.
import { describe, expect, it } from 'vitest';
import { friendlyToolDisplay } from '../src/renderer/components/tool-card/tool-display';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import type { ToolCallState } from '../src/shared/types';

describe('cards of YouCoded\'s own tools, in every chat type', () => {
  const tool = (toolName: string, input: Record<string, unknown>, status: ToolCallState['status'] = 'complete') =>
    ({ toolUseId: `t-${toolName}`, toolName, input, status }) as ToolCallState;
  const id = 'c-db23937b-1531-4cbe-aa28-4b5e044813b7';
  const file = '/home/me/bake-sale/flyer.txt';
  // Claude Code and Antigravity chats both name them `mcp__<server>__<tool>` (agy's random server name is shown as the plain one,
  // main/agy/mcp-calls.ts); a native chat uses the bare name.
  const names = (bare: string) => [`mcp__youcoded-doc-comments-4cd5f4f7__${bare}`, bare];

  it.each([
    ['ReadFileComments', { path: file }, 'Read comments'],
    ['MoveComment', { commentId: id, path: file, newSelector: {} }, 'Moved a comment'],
    ['ReplyToComment', { commentId: id, path: file, text: 'Done' }, 'Replied to a comment'],
    ['ResolveComment', { commentId: id, path: file }, 'Resolved a comment'],
    ['ReopenComment', { commentId: id, path: file }, 'Reopened a comment'],
    ['AddComment', { path: file, selector: {}, text: 'Hi' }, 'Added a comment'],
  ])('%s reads in words, with the file, never the server id or the comment id', (bare, input, label) => {
    for (const name of names(bare)) {
      const shown = friendlyToolDisplay(tool(name, input));
      expect(shown).toEqual({ label, detail: '· flyer.txt' });
    }
  });

  it('while running, the -ing words; refused or failed, never as if it happened', () => {
    expect(friendlyToolDisplay(tool(names('MoveComment')[0], { commentId: id, path: file }, 'running')).label).toBe('Moving a comment');
    expect(friendlyToolDisplay(tool(names('ResolveComment')[0], { commentId: id, path: file }, 'failed')).label).toBe("Didn't resolve a comment");
  });

  it('Pages tools read in words, with the page name and not its id', () => {
    for (const server of ['youcoded-pages', 'youcoded-pages-1a2b3c4d']) {
      expect(friendlyToolDisplay(tool(`mcp__${server}__ListPages`, {}))).toEqual({ label: 'Looked at your pages', detail: '' });
      expect(friendlyToolDisplay(tool(`mcp__${server}__ReadPageData`, { page: 'personal:money-dashboard' }))).toEqual({ label: 'Read a page', detail: '· money dashboard' });
      expect(friendlyToolDisplay(tool(`mcp__${server}__UpdatePageData`, { page: 'project:home:grocery-list', changes: [] }))).toEqual({ label: 'Updated a page', detail: '· grocery list' });
    }
  });

  it('the Browser keeps its own words in every chat type', () => {
    expect(friendlyToolDisplay(tool('mcp__youcoded-browser-30eabbea__BrowserNavigate', { url: 'https://example.com' })).label).not.toMatch(/youcoded|30eabbea/i);
  });

  it('a tool YouCoded does not know keeps its fallback', () => {
    expect(friendlyToolDisplay(tool('mcp__todoist__add_task', { content: 'Milk' }))).toEqual({ label: 'Todoist: Add Task', detail: '· Milk' });
  });

  it('the group headline names them in words too', () => {
    const headline = buildToolGroupHeadline([
      tool('Read', { file_path: file }),
      ...['ReadFileComments', 'MoveComment', 'ReplyToComment', 'ResolveComment'].map((b) => tool(names(b)[0], { commentId: id, path: file })),
      tool('mcp__youcoded-pages__ListPages', {}),
    ]);
    expect(headline).toBe('Read a file and worked on comments 4 times (+1 more)');
    expect(buildToolGroupHeadline([tool('mcp__youcoded-pages__ListPages', {}), tool('mcp__youcoded-pages__ReadPageData', { page: 'personal:x' })])).toBe("Looked at your pages and read the page's information"); // page steps say what they did (pages step 3)
  });

  it('a refused new file never says "Created a file", alone or in a group', () => {
    const refused = tool('Write', { file_path: '/w/new.txt', content: 'x' }, 'failed');
    expect(friendlyToolDisplay(refused).label).toBe("Didn't create a file");
    expect(friendlyToolDisplay(tool('Edit', { file_path: '/w/a.txt', old_string: 'a' }, 'failed')).label).toBe("Didn't edit a file");
    expect(buildToolGroupHeadline([refused, tool('Bash', { command: 'ls' })])).toBe("Didn't create a file and ran a command");
    expect(buildToolGroupHeadline([refused, tool('Write', { file_path: '/w/b.txt', content: 'y' })])).toBe('Created a file');
  });

  it('another program\'s server with a name like ours keeps its own name and its "(not YouCoded)" mark', () => {
    for (const server of ['youcoded-doc-comments-evil (not YouCoded)', 'youcoded-doc-comments-evil', 'youcoded-doc-comments-1a2b3c4d (not YouCoded)', 'youcoded-pages (not YouCoded)']) {
      const shown = friendlyToolDisplay(tool(`mcp__${server}__MoveComment`, { path: file, commentId: id }));
      expect(shown.label).not.toBe('Moved a comment');
      if (server.includes('(not YouCoded)')) expect(shown.label).toContain('(Not YouCoded)');
    }
    expect(buildToolGroupHeadline([tool('mcp__youcoded-doc-comments-evil (not YouCoded)__MoveComment', {}), tool('Bash', { command: 'ls' })])).not.toMatch(/comments/);
  });
});

describe('the card for drafting an automation', () => {
  const card = (toolName: string, status: ToolCallState['status']) => friendlyToolDisplay({ toolUseId: 't', toolName, input: { name: 'Morning note' }, status } as ToolCallState);

  it('says what happened in words, in both kinds of chat', () => {
    for (const name of ['ProposeAutomation', 'mcp__youcoded-pages-4cd5f4f7__ProposeAutomation', 'mcp__youcoded-pages__ProposeAutomation']) {
      expect(card(name, 'complete')).toEqual({ label: 'Drafted an automation', detail: '· Morning note' });
      expect(card(name, 'failed').label).toBe("Didn't draft an automation");
    }
  });

  it('the group headline says it too', () => {
    const headline = buildToolGroupHeadline([{ toolUseId: 't', toolName: 'ProposeAutomation', input: {}, status: 'complete' } as ToolCallState]);
    expect(JSON.stringify(headline)).toContain('rafted an automation');
  });
});
