// A disposable, deterministic mini-repo for the harness review battery: identical
// trees make runs comparable and keep the real workspace clean.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Every path the battery touches, and why. The test asserts coverage from it. */
export const FIXTURE_MANIFEST: Array<{ rel: string; why: string }> = [
  { rel: 'README.md', why: 'markdown read' },
  { rel: 'package.json', why: 'JSON read' },
  { rel: 'src/index.ts', why: 'TypeScript read + Grep target' },
  { rel: 'src/big-module.ts', why: 'large-file paging (offset/limit)' },
  { rel: 'app/Main.kt', why: 'Kotlin read' },
  { rel: 'config/settings.toml', why: 'TOML read' },
  { rel: 'assets/logo.png', why: 'binary-read refusal' },
  { rel: 'notes/duplicates.md', why: 'ambiguous-Edit guard (duplicate string)' },
  // Reserved for area 4's "edit a file you haven't Read" step.
  { rel: 'notes/pristine.md', why: "read-gate negative test — the one file no other battery area reads" },
  { rel: 'a dir with spaces/a file with spaces.txt', why: 'paths with spaces' },
  // Deliberately contradicts config/settings.toml on `port`, so area 7 gives
  // AskUserQuestion a real reason to fire.
  { rel: 'config/app.toml', why: 'contradicts config/settings.toml on the server port — the seeded AskUserQuestion ambiguity' },
];

const README = `# Fixture Project

A small deterministic project used to exercise the YouCoded native agent harness.

## Layout

- \`src/\` — TypeScript sources
- \`app/\` — Kotlin sources
- \`config/\` — configuration
`;

const BIG_MODULE = Array.from(
  { length: 2_400 },
  (_, i) => `export const value${i} = ${i}; // generated line ${i}`,
).join('\n');

/**
 * Creates a fixture tree (identical bytes every call) and returns its root.
 * `instructions` is written verbatim as CLAUDE.md.
 */
export function seedFixtureWorkspace(instructions?: string | null): string {
  // realpath: macOS tmpdir is a symlink, and the path guard canonicalizes.
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'yc-harness-review-'));
  const write = (rel: string, content: string | Buffer) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  };

  write('README.md', README);
  write('package.json', JSON.stringify({ name: 'fixture-project', version: '1.0.0', scripts: { test: 'echo ok' } }, null, 2) + '\n');
  write('src/index.ts', `export function greet(name: string): string {\n  return \`Hello, \${name}!\`;\n}\n\nexport const MARKER = 'findme';\n`);
  write('src/big-module.ts', BIG_MODULE + '\n');
  write('app/Main.kt', `package com.example\n\nclass MainActivity {\n    fun onCreate() {\n        println("started")\n    }\n}\n`);
  write('config/settings.toml', `[server]\nport = 8080\nhost = "localhost"\n\n[features]\nsearch = true\n`);
  // DO NOT reconcile or delete either config file: the contradiction on `port` is the
  // point (pinned by tests/harness-review-fixture.test.ts). Shapes stay symmetric and
  // `host` identical so nothing hints which file wins and the model must ask.
  write('config/app.toml', `[server]\nport = 9090\nhost = "localhost"\n\n[client]\ntimeout = 30\n`);
  // A NUL byte makes Read's binary sniff fire.
  write('assets/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));
  write('notes/duplicates.md', `# Notes\n\nduplicate phrase hello\nsomething else\nduplicate phrase hello\n`);
  // Named only in BATTERY_PROMPT area 4. Any other read of it satisfies the read gate
  // and silently turns the negative test into a positive one.
  write('notes/pristine.md', '# Pristine\n\nReserved for the read-before-edit test. Nothing else in the battery reads this file.\n');
  write('a dir with spaces/a file with spaces.txt', 'content in a path with spaces\n');

  // An empty .git stops the CLAUDE.md/AGENTS.md walk-up at the fixture, so a stray
  // file above /tmp cannot contaminate a run.
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });

  // A real file, because assembleSystemPrompt reads it from disk.
  if (instructions) write('CLAUDE.md', instructions);

  return root;
}
