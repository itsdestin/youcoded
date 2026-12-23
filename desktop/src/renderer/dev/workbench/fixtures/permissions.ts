import { FIXTURE_BASE } from './clock';
import { CROSS_PROJECT_SLUG, type StoredProject } from '../../../../shared/permission-types';

// Fixed timestamps: a moving clock makes "granted 3 days ago" non-reproducible.
const T0 = FIXTURE_BASE;
const at = (daysAgo: number) => new Date(T0 - daysAgo * 86_400_000).toISOString();

/** Keep these row shapes: a tool-wide grant, an MCP grant, and a legacy entry with no cwd. */
export function permissions(): StoredProject[] {
  return [
    {
      // "Always allow" on the user's own specialist applies everywhere: filed under CROSS_PROJECT_SLUG, no
      // cwd. Settings renders it first as "All projects".
      slug: CROSS_PROJECT_SLUG,
      rules: [
        { tool: 'Task', pattern: 'read-write:file:docs-writer@3f9a1c77be02', action: 'allow', match: 'exact', grantedAt: at(4) },
      ],
    },
    {
      slug: '-home-destin-youcoded-dev-youcoded',
      cwd: '/home/destin/youcoded-dev/youcoded',
      rules: [
        { tool: 'Bash', pattern: 'git push origin master', action: 'allow', grantedAt: at(2) },
        // No grantedAt = an older, wider grant, which now covers less.
        { tool: 'Bash', pattern: 'curl*', action: 'allow', match: 'glob' },
        { tool: 'Bash', pattern: 'npm install*', action: 'allow', match: 'glob', grantedAt: at(30) },
        { tool: 'Bash', pattern: 'npm run*', action: 'allow', match: 'glob', grantedAt: at(30) },
        { tool: 'Edit', pattern: 'desktop/src/renderer/App.tsx', action: 'allow', grantedAt: at(9) },
        // No pattern: must look visibly broader.
        { tool: 'Write', action: 'allow', grantedAt: at(1) },
        { tool: 'mcp__github__create_issue', action: 'allow', grantedAt: at(14) },
      ],
    },
    {
      // No `cwd` (older entry): the path cannot be recovered from the slug, so the UI must say so.
      slug: '-home-destin-notes',
      rules: [{ tool: 'Bash', pattern: 'rm -rf build', action: 'allow' }],
    },
  ];
}

/** A worktree sharing a basename with its parent repo. */
export function stressPermissions(): StoredProject[] {
  const long = 'cd packages/renderer && npm run build -- --mode production --sourcemap --outDir ../../dist/renderer';
  return [
    ...permissions(),
    {
      slug: '-home-destin-youcoded-dev-worktrees-youcoded',
      cwd: '/home/destin/youcoded-dev/worktrees/youcoded',
      rules: Array.from({ length: 40 }, (_, i) => ({
        tool: i % 4 === 0 ? 'Bash' : 'Edit',
        pattern: i % 4 === 0 ? `${long} # ${i}` : `src/very/deeply/nested/path/to/module-${i}.ts`,
        action: 'allow' as const,
        ...(i % 3 === 0 ? { grantedAt: at(i) } : {}),
      })),
    },
  ];
}
