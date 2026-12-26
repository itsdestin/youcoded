import { describe, it, expect } from 'vitest';
import { anyTextNote, describeRule, ruleKind } from '../src/renderer/components/permissions/describe-rule';

describe('describeRule', () => {
  // WHY: this is a permissions screen. The verbs are copy and are not pinned; the width, subject,
  // grouping and the no-leak rules are what tell a person how much they have allowed.
  it('describes admin approvals by their actual scope, never an internal tool id', () => {
    const admin = describeRule({ tool: 'AdminFullAuto', action: 'allow', match: 'exact' });
    expect(admin.width).toBe('tool-wide');
    expect(admin.subject).toBeUndefined();
    expect(admin.verb).not.toContain('AdminFullAuto');
    const bash = describeRule({ tool: 'Bash', pattern: 'sudo true', action: 'allow', match: 'exact' });
    expect(bash).toMatchObject({ subject: 'sudo true', width: 'exact' });
    expect(ruleKind({ tool: 'AdminFullAuto', action: 'allow' })).toBe('commands');
    expect(ruleKind({ tool: 'Bash', action: 'allow' })).toBe('commands');
  });

  it('keeps the command or path as the subject of a grant', () => {
    expect(describeRule({ tool: 'Bash', pattern: 'git push origin main', action: 'allow' }))
      .toMatchObject({ subject: 'git push origin main', width: 'exact' });
    const edit = describeRule({ tool: 'Edit', pattern: 'src/a.ts', action: 'allow' });
    const write = describeRule({ tool: 'Write', pattern: 'src/b.ts', action: 'allow' });
    expect(edit).toMatchObject({ subject: 'src/a.ts', width: 'exact' });
    expect(write).toMatchObject({ subject: 'src/b.ts', width: 'exact' });
    expect(edit.verb).not.toBe(write.verb);
  });

  it('names the server and tool for an MCP grant', () => {
    const d = describeRule({ tool: 'mcp__github__create_issue', action: 'allow' });
    expect(d.verb).toContain('create_issue');
    expect(d.verb).toContain('github');
    expect(d.width).toBe('exact');
  });

  // A server id containing a double underscore must not swallow the tool name.
  it('splits an MCP id on the FIRST separator after the prefix', () => {
    const verb = describeRule({ tool: 'mcp__my__server__do_thing', action: 'allow' }).verb;
    expect(verb).toContain('server__do_thing');
    expect(verb).toMatch(/\bmy\b/);
  });

  it('flags a pattern-less grant as tool-wide', () => {
    expect(describeRule({ tool: 'Write', action: 'allow' })).toMatchObject({ subject: undefined, width: 'tool-wide' });
  });

  // The type permits deny; nothing writes one today, but the UI must not
  // render a deny rule as though it were a grant.
  it('describes a deny rule as a block, not a grant', () => {
    const deny = describeRule({ tool: 'Bash', pattern: 'sudo *', action: 'deny' });
    const allow = describeRule({ tool: 'Bash', pattern: 'sudo *', action: 'allow' });
    expect(deny.verb).not.toBe(allow.verb);
    expect(deny.verb).toMatch(/never|not|block|deny/i);
    expect(deny).toMatchObject({ subject: 'sudo *', width: 'exact' });
  });

  it('falls back to the tool name for an unknown tool', () => {
    const d = describeRule({ tool: 'SomeFutureTool', pattern: 'x', action: 'allow' });
    expect(d.verb).toContain('SomeFutureTool');
    expect(d).toMatchObject({ subject: 'x', width: 'exact' });
  });

  // Remembered Task grants must never show the raw `${charter}:${work_dir}` key or say "Task" out loud.
  describe('Task grants', () => {
    it('shows only the folder as the subject, and read-only reads differently from read-write', () => {
      const ro = describeRule({ tool: 'Task', pattern: 'read-only:/home/x/proj', action: 'allow' });
      const rw = describeRule({ tool: 'Task', pattern: 'read-write:/home/x/proj', action: 'allow' });
      expect(ro).toMatchObject({ subject: '/home/x/proj', width: 'exact' });
      expect(rw).toMatchObject({ subject: '/home/x/proj', width: 'exact' });
      expect(ro.verb).not.toBe(rw.verb);
      for (const d of [ro, rw]) expect(`${d.verb} ${d.subject}`).not.toMatch(/read-only:|read-write:|\bTask\b/);
    });

    it('renders a bare-path pattern (unknown-agent fallback) without a charter prefix', () => {
      expect(describeRule({ tool: 'Task', pattern: '/home/x/proj', action: 'allow' }))
        .toMatchObject({ subject: '/home/x/proj', width: 'exact' });
    });

    it('renders a pattern-less Task grant as broad', () => {
      const d = describeRule({ tool: 'Task', action: 'allow' });
      expect(d.width).toBe('tool-wide');
      expect(d.subject).toBeUndefined();
      expect(d.verb).not.toMatch(/\bTask\b/);
    });

    it('groups under "commands", not the "other" catch-all', () => {
      expect(ruleKind({ tool: 'Task', pattern: 'read-only:/home/x/proj', action: 'allow' })).toBe('commands');
    });
  });

  // A grant on a FILE-DEFINED helper carries the helper's id and its file's content hash. Those are
  // internal syntax on a screen for non-developers and must never reach the person.
  describe('file-defined helper grants', () => {
    it('a user-folder grant covers every project, with no subject to imply a place', () => {
      const d = describeRule({ tool: 'Task', pattern: 'read-write:file:docs-writer@aaaaaaaaaaaa', action: 'allow' });
      expect(d.subject).toBeUndefined();
      expect(d.width).toBe('exact');
      expect(d.verb).toContain('docs-writer');
      expect(d.verb).toMatch(/every project/i);
    });

    it('a project-scoped grant names the folder it is pinned to', () => {
      const d = describeRule({ tool: 'Task', pattern: 'read-only:/work/proj:file:repo-reviewer@bbbbbbbbbbbb', action: 'allow' });
      expect(d.subject).toBe('/work/proj');
      expect(d.verb).toContain('repo-reviewer');
    });

    // The file-defined branch runs first, so a built-in's grant (no `file:` segment) must be unchanged.
    it('a built-in grant is untouched by the file-defined branch', () => {
      expect(describeRule({ tool: 'Task', pattern: 'read-write:/work/proj', action: 'allow' }))
        .toMatchObject({ subject: '/work/proj', width: 'exact' });
      expect(describeRule({ tool: 'Task', pattern: 'read-only:/work/proj', action: 'allow' }))
        .toMatchObject({ subject: '/work/proj', width: 'exact' });
    });

    // The one non-hex fingerprint task.ts can substitute is the literal 'unverified'.
    it('reads the same way when the fingerprint is the literal "unverified"', () => {
      const d = describeRule({ tool: 'Task', pattern: 'read-write:file:docs-writer@unverified', action: 'allow' });
      expect(d.subject).toBeUndefined();
      expect(d.verb).toContain('docs-writer');
      const p = describeRule({ tool: 'Task', pattern: 'read-only:/work/proj:file:repo-reviewer@unverified', action: 'allow' });
      expect(p.subject).toBe('/work/proj');
    });

    it('never leaks the hash or the file: marker into what the screen shows', () => {
      const patterns = [
        'read-write:file:docs-writer@aaaaaaaaaaaa',
        'read-only:/work/proj:file:repo-reviewer@bbbbbbbbbbbb',
        'read-write:file:docs-writer@unverified',
      ];
      for (const pattern of patterns) {
        const d = describeRule({ tool: 'Task', pattern, action: 'allow' });
        expect(`${d.verb} ${d.subject ?? ''}`).not.toContain('file:');
        expect(`${d.verb} ${d.subject ?? ''}`).not.toMatch(/@[0-9a-f]{4}/);
        expect(`${d.verb} ${d.subject ?? ''}`).not.toContain('unverified');
      }
    });
  });

  // A specialist-keyed rule names the specialist, never the assistant itself.
  describe('specialist-keyed rules', () => {
    it('names the specialist by its display name, not its raw id', () => {
      const scoped = describeRule({ tool: 'Bash', pattern: 'npm test*', action: 'allow', specialist: 'worker' });
      const plain = describeRule({ tool: 'Bash', pattern: 'npm test*', action: 'allow' });
      expect(scoped).toMatchObject({ subject: 'npm test*', width: 'exact' });
      expect(scoped.verb).toContain('Worker');
      expect(scoped.verb).not.toBe(plain.verb);
    });

    it('still reports breadth correctly for a pattern-less specialist grant', () => {
      expect(describeRule({ tool: 'Write', action: 'allow', specialist: 'worker' }))
        .toMatchObject({ subject: undefined, width: 'tool-wide' });
    });

    it('an unscoped rule (no specialist) is unaffected', () => {
      const d = describeRule({ tool: 'Bash', pattern: 'npm test*', action: 'allow' });
      expect(d).toMatchObject({ subject: 'npm test*', width: 'exact' });
      expect(d.verb).not.toMatch(/specialist/i);
    });

    // A specialist not yet in the local display-name table must still read as a name.
    it('falls back to a capitalised name for an unmapped specialist id', () => {
      expect(describeRule({ tool: 'Bash', pattern: 'x*', action: 'allow', specialist: 'archivist' }).verb).toContain('Archivist');
    });
  });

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

// A saved answer for a shell or interpreter with no script would run any text it is given, so it stops
// counting. The note says so, naming an example of what now asks; its wording is not pinned.
describe('the note on a saved answer that no longer covers "run whatever it is given"', () => {
  const note = (pattern: string, match: 'exact' | 'glob') => anyTextNote({ tool: 'Bash', pattern, action: 'allow', match });

  it('marks an exact rule for a shell with no script, and no rule that names one', () => {
    for (const pattern of ['bash', 'python3 -']) expect(note(pattern, 'exact'), pattern).not.toBeNull();
    for (const pattern of ['bash build.sh', 'npm test', 'echo "ls" | bash']) expect(note(pattern, 'exact'), pattern).toBeNull();
  });

  it('marks a wildcard that used to cover one, with the command that now asks', () => {
    const examples: Record<string, string> = {
      'poetry run*': 'poetry run python', '*': 'python', 'php *': 'php -a',
      'python3 *': 'python3 -i', 'python3*': 'python3 -i', 'node *': 'node -i', 'perl *': 'perl -i', 'ruby *': 'ruby -i',
    };
    for (const [pattern, example] of Object.entries(examples)) expect(note(pattern, 'glob'), pattern).toContain(`“${example}”`);
    // Still used otherwise, so it reads differently from a rule that is dead altogether.
    expect(note('python3 *', 'glob')).not.toBe(note('bash', 'exact'));
    for (const pattern of ['npm test*', 'git *', 'bash build.sh*']) expect(note(pattern, 'glob'), pattern).toBeNull();
  });
});
