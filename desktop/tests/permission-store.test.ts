import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { PermissionStore } from '../src/main/harness/permission-store';
import { CROSS_PROJECT_SLUG, isCrossProjectRule } from '../src/shared/permission-types';
import { nativeStoreSlug } from '../src/main/slug-encoding';

let home: NativeHome; let store: PermissionStore; let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-store-'));
  home = new NativeHome(dir);           // match NativeHome's real constructor — see native-home.test.ts
  store = new PermissionStore(home);
});

// NativeHome joins '.youcoded' onto the home root; the corrupt-file test seeds
// the JSON directly there (simulating a hand-edited file) to exercise the
// wrong-shape guard without going through the store.
function seedPermissionsFile(contents: string) {
  const ycDir = path.join(dir, '.youcoded');
  fs.mkdirSync(ycDir, { recursive: true });
  fs.writeFileSync(path.join(ycDir, 'permissions.json'), contents, 'utf8');
}

describe('PermissionStore', () => {
  it('returns [] for an unknown project', async () => {
    expect(await store.rulesFor('/some/project')).toEqual([]);
  });
  it('persists a remembered rule per project slug and reads it back', async () => {
    await store.remember('/some/project', { tool: 'Bash', pattern: 'npm test*', action: 'allow' });
    const rules = await store.rulesFor('/some/project');
    // toMatchObject, not toEqual: stored rules also carry a `grantedAt` stamp the
    // permission engine never reads (M5 2a provenance), so an exact-shape
    // assertion here would be asserting the absence of a field on purpose.
    expect(rules).toMatchObject([{ tool: 'Bash', pattern: 'npm test*', action: 'allow' }]);
    expect(rules).toHaveLength(1);
    expect(await store.rulesFor('/other/project')).toEqual([]); // scoped
  });
  it('dedups identical rules', async () => {
    await store.remember('/p', { tool: 'Edit', pattern: 'src/*', action: 'allow' });
    await store.remember('/p', { tool: 'Edit', pattern: 'src/*', action: 'allow' });
    expect((await store.rulesFor('/p')).length).toBe(1);
  });
  it('tolerates a wrong-shape (valid JSON) permissions.json', async () => {
    seedPermissionsFile('{}'); // hand-edited: valid JSON, no projects map
    expect(await store.rulesFor('/p')).toEqual([]);
    await store.remember('/p', { tool: 'Bash', pattern: 'ls*', action: 'allow' });
    expect(await store.rulesFor('/p')).toMatchObject([{ tool: 'Bash', pattern: 'ls*', action: 'allow' }]);
  });

  // ── Management-UI surface (M5 2a): list / remove / removeProject + provenance ──

  it('lists projects with their rules', async () => {
    await store.remember('/home/d/proj', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    const projects = await store.list();
    expect(projects).toHaveLength(1);
    expect(projects[0].rules[0].pattern).toBe('ls');
  });

  // The whole reason removal keys by slug: remember() must record the cwd, or the
  // UI has no path to show and no way to get one back from the lossy slug.
  it('records the cwd and a grantedAt timestamp', async () => {
    await store.remember('/home/d/proj', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    const [p] = await store.list();
    expect(p.cwd).toBe('/home/d/proj');
    expect(typeof p.rules[0].grantedAt).toBe('string');
  });

  // The trap: remember() rebuilds the entry as { rules }, which drops cwd on the
  // SECOND write to the same project.
  it('preserves the recorded cwd across a later remember', async () => {
    await store.remember('/home/d/proj', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    await store.remember('/home/d/proj', { tool: 'Bash', pattern: 'pwd', action: 'allow' });
    const [p] = await store.list();
    expect(p.cwd).toBe('/home/d/proj');
    expect(p.rules).toHaveLength(2);
  });

  // A repeat approval must NOT look like a fresh grant — the dedupe compares only
  // (tool, pattern, action), so grantedAt stays pinned to the FIRST approval.
  it('does not refresh grantedAt when the same rule is remembered again', async () => {
    await store.remember('/home/d/proj', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    const first = (await store.list())[0].rules[0].grantedAt;
    // WHY move the clock instead of sleeping: a refreshed grantedAt would show a later time.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 1000);
      await store.remember('/home/d/proj', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    } finally { vi.useRealTimers(); }
    const after = await store.list();
    expect(after[0].rules).toHaveLength(1);
    expect(after[0].rules[0].grantedAt).toBe(first);
  });

  it('removes a rule by slug and reports the hit', async () => {
    const rule = { tool: 'Bash', pattern: 'ls', action: 'allow' as const };
    await store.remember('/home/d/proj', rule);
    const [p] = await store.list();
    await expect(store.remove(p.slug, rule)).resolves.toBe(true);
    expect((await store.list())[0]?.rules ?? []).toHaveLength(0);
  });

  it('reports false when nothing matched', async () => {
    await store.remember('/home/d/proj', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    const [p] = await store.list();
    await expect(store.remove(p.slug, { tool: 'Bash', pattern: 'nope', action: 'allow' })).resolves.toBe(false);
  });

  // Pre-UI entries have neither cwd nor grantedAt and must still be listable and
  // removable — they are exactly the rules a user most wants to audit.
  it('lists and removes a legacy entry with no cwd', async () => {
    await home.writeJson('permissions.json', { v: 1, projects: { '-legacy': { rules: [{ tool: 'Bash', pattern: 'ls', action: 'allow' }] } } });
    const [p] = await store.list();
    expect(p.slug).toBe('-legacy');
    expect(p.cwd).toBeUndefined();
    await expect(store.remove('-legacy', { tool: 'Bash', pattern: 'ls', action: 'allow' })).resolves.toBe(true);
  });

  it('returns [] for a missing or wrong-shape file', async () => {
    await expect(store.list()).resolves.toEqual([]); // file absent entirely
    await home.writeJson('permissions.json', { projects: null });
    await expect(store.list()).resolves.toEqual([]);
  });

  it('removeProject drops the whole slice', async () => {
    await store.remember('/home/d/proj', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    const [p] = await store.list();
    await expect(store.removeProject(p.slug)).resolves.toBe(true);
    await expect(store.list()).resolves.toEqual([]);
  });

  it('removeProject reports false for a slug that was never granted', async () => {
    await expect(store.removeProject('-never-granted')).resolves.toBe(false);
  });

  // ── Task 11: specialist-keyed identity (one axis of sameRule's QUINT) ──────

  it('does NOT dedupe a specialist-keyed rule against the root session\'s identical rule', async () => {
    // Same (tool, pattern, action) as the root grant below, but scoped to the
    // 'worker' specialist — one axis of sameRule's identity. If dedupe only
    // compared the triple, this would silently vanish into the root grant,
    // which is exactly the widening this task exists to prevent.
    await store.remember('/p', { tool: 'Bash', pattern: 'npm test*', action: 'allow' });
    await store.remember('/p', { tool: 'Bash', pattern: 'npm test*', action: 'allow', specialist: 'worker' });
    const rules = await store.rulesFor('/p');
    expect(rules).toHaveLength(2);
    expect(rules.find((r) => r.specialist === 'worker')).toMatchObject({ tool: 'Bash', pattern: 'npm test*', action: 'allow' });
    expect(rules.find((r) => r.specialist === undefined)).toMatchObject({ tool: 'Bash', pattern: 'npm test*', action: 'allow' });
  });

  it('dedupes two specialist-keyed rules for the SAME specialist', async () => {
    await store.remember('/p', { tool: 'Bash', pattern: 'ls', action: 'allow', specialist: 'worker' });
    await store.remember('/p', { tool: 'Bash', pattern: 'ls', action: 'allow', specialist: 'worker' });
    expect((await store.rulesFor('/p')).length).toBe(1);
  });

  it('removes only the specialist-keyed rule, leaving the root rule with the same triple intact', async () => {
    await store.remember('/p', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    await store.remember('/p', { tool: 'Bash', pattern: 'ls', action: 'allow', specialist: 'worker' });
    const [p] = await store.list();
    await expect(store.remove(p.slug, { tool: 'Bash', pattern: 'ls', action: 'allow', specialist: 'worker' })).resolves.toBe(true);
    const remaining = (await store.list())[0].rules;
    expect(remaining).toHaveLength(1);
    expect(remaining[0].specialist).toBeUndefined();
  });

  // ── Task 11: file version — the reader accepts v1, every write emits v2 ────

  it('reads rules from a v1 file (no version bump on a pure read)', async () => {
    await home.writeJson('permissions.json', { v: 1, projects: { '-p': { cwd: '/p', rules: [{ tool: 'Bash', pattern: 'ls', action: 'allow' }] } } });
    expect(await store.rulesFor('/p')).toMatchObject([{ tool: 'Bash', pattern: 'ls', action: 'allow' }]);
  });

  it('a v1 file on disk round-trips unchanged except the version stamp', async () => {
    const ycDir = path.join(dir, '.youcoded');
    fs.mkdirSync(ycDir, { recursive: true });
    const before = { v: 1, projects: { '-p': { cwd: '/p', rules: [{ tool: 'Bash', pattern: 'ls', action: 'allow' as const }] } } };
    fs.writeFileSync(path.join(ycDir, 'permissions.json'), JSON.stringify(before), 'utf8');
    // A write that matches NOTHING — the "nothing to remove" branch still goes
    // through mutateJson (every write emits v:2), but must not otherwise touch
    // the existing project/rule data.
    await expect(store.remove('-p', { tool: 'Bash', pattern: 'nope', action: 'allow' })).resolves.toBe(false);
    const after = JSON.parse(fs.readFileSync(path.join(ycDir, 'permissions.json'), 'utf8'));
    expect(after.v).toBe(2);
    expect(after.projects).toEqual(before.projects);
  });

  it('every write stamps v:2, even starting from a missing file', async () => {
    await store.remember('/p', { tool: 'Bash', pattern: 'ls', action: 'allow' });
    const raw = JSON.parse(fs.readFileSync(path.join(dir, '.youcoded', 'permissions.json'), 'utf8'));
    expect(raw.v).toBe(2);
  });
});

describe('PermissionStore — legacy normalization and sameRule identity', () => {
  it('a stored rule with no match field reads back as exact', async () => {
    // Written before this feature existed: the raw command, evaluated as a glob.
    await store.remember('/p', { tool: 'Bash', pattern: 'rm *.log', action: 'allow' });
    const rules = await store.rulesFor('/p');
    expect(rules[0].match).toBe('exact');
  });

  it('normalization also applies to the management list', async () => {
    await store.remember('/p', { tool: 'Bash', pattern: 'rm *.log', action: 'allow' });
    const projects = await store.list();
    expect(projects[0].rules[0].match).toBe('exact');
  });

  it('remove() matches a normalized rule against an un-normalized disk row', async () => {
    await store.remember('/p', { tool: 'Bash', pattern: 'rm *.log', action: 'allow' });
    const listed = (await store.list())[0];
    // The renderer round-trips exactly what list() gave it — which now carries
    // match:'exact' while the disk row does not.
    expect(await store.remove(listed.slug, listed.rules[0])).toBe(true);
    expect(await store.rulesFor('/p')).toEqual([]);
  });

  it('two grants differing only in match are different grants', async () => {
    const exact = { tool: 'Bash', pattern: 'npm run build', action: 'allow' as const, match: 'exact' as const };
    const wide = { tool: 'Bash', pattern: 'npm run*', action: 'allow' as const, match: 'glob' as const };
    await store.remember('/p', exact);
    await store.remember('/p', wide);
    expect(await store.rulesFor('/p')).toHaveLength(2);
    const slug = (await store.list())[0].slug;
    expect(await store.remove(slug, wide)).toBe(true);
    const left = await store.rulesFor('/p');
    expect(left).toHaveLength(1);
    expect(left[0].pattern).toBe('npm run build');
  });

  it('re-approving the same grant does not duplicate it or reset its date', async () => {
    const rule = { tool: 'Bash', pattern: 'npm run build', action: 'allow' as const, match: 'exact' as const };
    await store.remember('/p', rule);
    const first = (await store.list())[0].rules[0].grantedAt;
    await store.remember('/p', rule);
    const after = (await store.list())[0].rules;
    expect(after).toHaveLength(1);
    expect(after[0].grantedAt).toBe(first);
  });

  // ── The cross-project bucket (D2, 2026-08-26) ──────────────────────────────
  // A grant on a specialist defined in a folder the USER owns was promised —
  // by the card, by describeRule and by the docs — to apply "in every project".
  // Before this bucket it was filed under whichever folder happened to be open,
  // so the next project asked again and the promise was simply false.

  // The Task subject IS the grant width (tools/task.ts), so these two shapes are
  // the whole discriminator and each test below uses the real ones.
  const userRule = { tool: 'Task', pattern: 'read-write:file:docs-writer@a1b2c3d4e5f6', action: 'allow' as const, match: 'exact' as const };
  const projectRule = { tool: 'Task', pattern: 'read-only:/work/alpha:file:repo-reviewer@0f1e2d3c4b5a', action: 'allow' as const, match: 'exact' as const };

  it("a user-scoped specialist grant lands in the reserved bucket, with no cwd", async () => {
    await store.remember('/work/alpha', userRule);
    const bucket = (await store.list()).find((p) => p.slug === CROSS_PROJECT_SLUG);
    expect(bucket).toBeDefined();
    expect(bucket!.rules).toMatchObject([{ tool: 'Task', pattern: userRule.pattern }]);
    // The bucket is not a place. Recording the folder that happened to be open
    // would put a path under a card that applies everywhere.
    expect(bucket!.cwd).toBeUndefined();
    // And it is filed nowhere else — the folder it was approved in has nothing.
    expect((await store.list()).map((p) => p.slug)).toEqual([CROSS_PROJECT_SLUG]);
  });

  it('reads back in a DIFFERENT project — the actual "every project" promise', async () => {
    await store.remember('/work/alpha', userRule);
    expect(await store.rulesFor('/work/beta')).toMatchObject([{ pattern: userRule.pattern }]);
  });

  it("unions the bucket with the project's own rules, bucket first", async () => {
    await store.remember('/work/alpha', userRule);
    await store.remember('/work/alpha', { tool: 'Bash', pattern: 'npm test', action: 'allow' });
    const rules = await store.rulesFor('/work/alpha');
    expect(rules.map((r) => r.pattern)).toEqual([userRule.pattern, 'npm test']);
    // Two separate slices on disk, not one merged folder entry — that is what
    // lets Settings show them as two cards and revoke them independently.
    expect((await store.list()).map((p) => p.slug).sort())
      .toEqual([CROSS_PROJECT_SLUG, nativeStoreSlug('/work/alpha')].sort());
  });

  it('a PROJECT-scoped specialist grant stays under its own folder, never the bucket', async () => {
    // The subject carries a work dir before ':file:', which is exactly what must
    // keep a repo-shipped helper's grant from travelling to another repo.
    expect(isCrossProjectRule(projectRule)).toBe(false);
    await store.remember('/work/alpha', projectRule);
    const slugs = (await store.list()).map((p) => p.slug);
    expect(slugs).not.toContain(CROSS_PROJECT_SLUG);
    expect(await store.rulesFor('/work/beta')).toEqual([]);
    expect(await store.rulesFor('/work/alpha')).toMatchObject([{ pattern: projectRule.pattern }]);
  });

  it('remove() takes the bucket back, by its reserved slug like any other', async () => {
    await store.remember('/work/alpha', userRule);
    const listed = (await store.list()).find((p) => p.slug === CROSS_PROJECT_SLUG)!;
    expect(await store.remove(CROSS_PROJECT_SLUG, listed.rules[0])).toBe(true);
    expect(await store.rulesFor('/work/beta')).toEqual([]);
  });

  it('removeProject() clears the whole bucket and leaves a folder alone', async () => {
    await store.remember('/work/alpha', userRule);
    await store.remember('/work/alpha', { tool: 'Bash', pattern: 'npm test', action: 'allow' });
    expect(await store.removeProject(CROSS_PROJECT_SLUG)).toBe(true);
    expect(await store.rulesFor('/work/alpha')).toMatchObject([{ pattern: 'npm test' }]);
  });

  it('a v1 file with no bucket still reads fine', async () => {
    // The bucket is a new KEY, not a new file format — nothing migrates, so a
    // file written before it existed must read exactly as it always did.
    seedPermissionsFile(JSON.stringify({ v: 1, projects: { '-p': { rules: [{ tool: 'Bash', pattern: 'ls', action: 'allow' }] } } }));
    expect(await store.rulesFor('/p')).toMatchObject([{ tool: 'Bash', pattern: 'ls', match: 'exact' }]);
  });
});

// The one function that decides whether a grant travels. Its input is the
// SUBJECT tools/task.ts builds, so these are the three real shapes.
describe('isCrossProjectRule', () => {
  it('is true only for a Task subject with no work dir before file:', () => {
    expect(isCrossProjectRule({ tool: 'Task', pattern: 'read-write:file:docs-writer@a1b2c3d4e5f6' })).toBe(true);
    expect(isCrossProjectRule({ tool: 'Task', pattern: 'read-only:file:notes@0f1e2d3c4b5a' })).toBe(true);
  });

  it('is false for a project-scoped subject — the work dir sits before file:', () => {
    expect(isCrossProjectRule({ tool: 'Task', pattern: 'read-only:/work/alpha:file:repo-reviewer@0f1e2d3c4b5a' })).toBe(false);
    // A Windows work dir, which contains a colon of its own.
    expect(isCrossProjectRule({ tool: 'Task', pattern: 'read-write:C:/work/alpha:file:repo-reviewer@0f1e2d3c4b5a' })).toBe(false);
  });

  it("is false for a built-in hire's subject and for anything that is not a hire", () => {
    expect(isCrossProjectRule({ tool: 'Task', pattern: 'read-only:/work/alpha' })).toBe(false);
    expect(isCrossProjectRule({ tool: 'Task' })).toBe(false);
    // Not a Task at all: a Bash command that merely looks like the shape.
    expect(isCrossProjectRule({ tool: 'Bash', pattern: 'read-write:file:docs-writer@a1b2c3d4e5f6' })).toBe(false);
  });
});
