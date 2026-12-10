import { describe, it, expect } from 'vitest';
import { describeRule, ruleKind } from '../src/renderer/components/permissions/describe-rule';

describe('describeRule', () => {
  // M5 2c: 'broad' was a boolean, and an exact grant and a scoped one are BOTH
  // "not broad" while covering wildly different amounts. The screen has to tell
  // them apart, so the flag became a three-way width.
  describe('width', () => {
    it('a legacy rule with no match reads as exact — PermissionStore normalizes on read', () => {
      expect(describeRule({ tool: 'Bash', pattern: 'ls -la', action: 'allow' }).width).toBe('exact');
      expect(describeRule({ tool: 'Bash', pattern: 'ls -la', action: 'allow', match: 'exact' }).width).toBe('exact');
    });

    it('a scoped push rule is wide and reads as a whole sentence', () => {
      const d = describeRule({
        tool: 'Bash', pattern: 'git push*origin master', action: 'allow', match: 'glob',
      });
      expect(d.width).toBe('wide');
      expect(d.verb).toBe('Pushing to master');
      expect(d.subject).toBeUndefined();
    });

    it('a generic wide rule reads as its own sentence too', () => {
      expect(describeRule({ tool: 'Bash', pattern: 'npm run*', action: 'allow', match: 'glob' }).verb)
        .toBe('Any npm run command');
    });

    it('a wide pattern this module cannot phrase falls back to verb + subject', () => {
      // Not a shape this app produces; the screen still renders something honest
      // rather than inventing a sentence.
      const d = describeRule({ tool: 'Bash', pattern: 'we?rd', action: 'allow', match: 'glob' });
      expect(d.verb).toBe('Run');
      expect(d.subject).toBe('we?rd');
      expect(d.width).toBe('wide');
    });

    it('an MCP grant reports exact, not tool-wide', () => {
      expect(describeRule({ tool: 'mcp__srv__tool', action: 'allow' }).width).toBe('exact');
    });

    it('a specialist grant keeps its own sentence and its own width', () => {
      expect(describeRule({ tool: 'Task', pattern: 'read-only:/home/x/proj', action: 'allow' }).width).toBe('exact');
      expect(describeRule({ tool: 'Task', action: 'allow' }).width).toBe('tool-wide');
    });

    it('a remembered grant for a comment-mutation tool files under "files", same as Edit/Write', () => {
      // T8 review F1: every one of these tools' remembered rules is, by
      // construction, a Word/Excel-targeted write (the plain-text case never
      // prompts, so no "Always allow" ever exists for it) — so it should sit
      // next to a remembered Edit/Write grant on the same file, not under the
      // `other` catch-all a specialist or unrecognized future tool falls into.
      for (const tool of ['ReplyToComment', 'ResolveComment', 'ReopenComment', 'AddComment', 'MoveComment']) {
        expect(ruleKind({ tool, pattern: 'docs/brief.docx', action: 'allow' }), tool).toBe('files');
      }
    });

    it('ReadFileComments stays uncategorized, same as Read — it never mutates anything', () => {
      expect(ruleKind({ tool: 'ReadFileComments', action: 'allow' })).toBe('other');
      expect(ruleKind({ tool: 'Read', action: 'allow' })).toBe('other');
    });

    it('no description ever contains rule syntax', () => {
      const rules = [
        { tool: 'Bash', pattern: 'git push*origin master', action: 'allow' as const, match: 'glob' as const },
        { tool: 'Bash', pattern: 'npm run*', action: 'allow' as const, match: 'glob' as const },
        { tool: '*', action: 'allow' as const },
      ];
      for (const r of rules) {
        const d = describeRule(r);
        expect(`${d.verb} ${d.subject ?? ''}`).not.toMatch(/[*?]/);
      }
    });
  });
});
