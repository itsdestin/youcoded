import { APP_VERSION } from '../../../app-version';
import { createContentMatcher } from '../../../../main/chatsearch-index/search-core';
import { rankFiles } from '../../../../shared/file-mention';
import { FULL_READ_MAX_BYTES } from '../../../../shared/artifacts/editable-path-policy';
import { REMOTE_TEXT_PREVIEW_MAX_BYTES, REMOTE_BINARY_PREVIEW_MAX_BYTES } from '../../../../shared/remote-file-limits';
import { isRemoteMode } from '../../../platform';
import { REMOTE_UNSUPPORTED_EVENT, remoteFeatureName, remoteUnsupportedMessage } from '../../../remote-unsupported';
import { previewKind } from '../../../../shared/artifacts/categorization';
import type { ComputerFile } from '../../../../shared/computer-files';
import { READ_HEAD_DEFAULT_BYTES, READ_HEAD_MAX_BYTES } from '../../../../shared/read-head';
import {
  projects as artifactProjects,
  projectsWithCounts,
  sessionArtifacts,
  allFiles,
  CONTENT as ARTIFACT_CONTENT,
  SAMPLE_PNG_BASE64,
  SAMPLE_SVG,
  makeDetailPngBase64,
  makeSamplePdfBase64,
  contextGroups,
  studentProjects,
  studentProjectsWithCounts,
  studentAllFiles,
  studentSessionFiles,
  studentContextGroups,
} from '../fixtures/artifacts';
import type { ArtifactRecord } from '../../../../shared/artifacts/types';
import { resolveFixture, CS_ERR_READ } from '../fixtures/chatsearch';
import { SHEET_BEFORE, SHEET_AFTER } from '../fixtures/sheets';
import { SHEET_BY_REP } from '../fixtures/sheets-by-rep';
import { DOC_LAUNCH_BRIEF } from '../fixtures/docs';
import { stressRowCount } from '../scenarios';
import type {
  GitFileStatusResult,
  GitFileReviewResult,
  GitLogEntry,
  GitCommitFileDiffResult,
  GitOpResult,
} from '../../../../shared/git-types';
import type { StructuredPatchHunk } from '../../../../shared/types';
import { folderPageFromRecords } from '../../../../shared/artifacts/folder-page';
import { OFFICE_EDITOR_ORIGIN, officeSampleUrl } from '../fixtures/office';
import type { Ns, MockContext } from './context';

// Workbench fake: files, folders, projects, git and past chats.

// artifactId -> pretend on-disk size, for the over-cap states. Those with no text body answer
// binary:true (never orphan), so they reach the handoff view.
const BINARY_FIXTURES: Record<string, number> = {
  'a-clip-mp4': 18 * 1024 * 1024,
};

const OVERSIZE_FIXTURES: Record<string, number> = {
  'a-big-log': 8.4 * 1024 * 1024,     // under FULL_READ_MAX_BYTES: offers "Load the whole file"
  'a-huge-dump': 500 * 1024 * 1024,   // above it: no load action
};

// The computer's folders for the remote file picker (HostFilePicker).
const pickerFolder = (path: string, itemCount?: number): ComputerFile => ({ name: path.split('/').pop()!, path, isFolder: true, itemCount });
const pickerFile = (path: string, sizeBytes: number, minutesAgo: number, folder?: string): ComputerFile =>
  ({ name: path.split('/').pop()!, path, isFolder: false, sizeBytes, mtimeMs: Date.now() - minutesAgo * 60_000, folder });
const PICKER_PLACES: ComputerFile[] = [
  { name: 'Home', path: '/home/sam', isFolder: true, folder: '/home/sam' },
  pickerFolder('/home/sam/Desktop', 6), pickerFolder('/home/sam/Documents', 48), pickerFolder('/home/sam/Downloads', 112), pickerFolder('/home/sam/Pictures', 86),
  { name: 'Whole computer', path: '/', isFolder: true, folder: '/' },
];
const PICKER_RECENT: ComputerFile[] = [
  pickerFile('/home/sam/Pictures/works_town_mid.png', 1_800_000, 4, 'Pictures'), pickerFile('/home/sam/Downloads/Lease renewal.pdf', 240_000, 60, 'Downloads'),
  pickerFile('/home/sam/Documents/budget-2027.xlsx', 88_000, 1500, 'Documents'), pickerFile('/home/sam/Documents/trip notes.md', 4_100, 1600, 'Documents'),
];
const PICKER_PICTURES: ComputerFile[] = [
  pickerFolder('/home/sam/Pictures/Screenshots', 41), pickerFolder('/home/sam/Pictures/Town maps', 12),
  pickerFile('/home/sam/Pictures/works_town_mid.png', 1_800_000, 4), pickerFile('/home/sam/Pictures/works_town_small.png', 420_000, 6),
  pickerFile('/home/sam/Pictures/garden plan.jpg', 2_100_000, 27_000), pickerFile('/home/sam/Pictures/receipt-oct.pdf', 96_000, 79_000),
];

// Canned fs.readHead heads for attachment cards; the markdown one must render as markup.
const WORKBENCH_MARKDOWN_HEAD = [
  '## Design notes',
  '',
  'Composer chips become **cards** with a real preview.',
  '',
  '- image → thumbnail',
  '- markdown → rendered',
  '- text → mono block',
].join('\n');

const WORKBENCH_TEXT_HEADS: Record<string, string> = {
  txt: 'Call Sam about the venue\nOrder 40 chairs\nConfirm catering by Fri\nPrint name tags',
  json: `{\n  "name": "youcoded",\n  "version": "${APP_VERSION || '0.0.0'}",\n  "private": true\n}`,
  csv: 'item,qty,cost\nchairs,40,320\ntables,8,560\ncatering,1,1400',
  ts: 'interface Attachment {\n  path: string;\n  name: string;\n}',
};

export function createFileMocks(ctx: MockContext) {
  const { store, descriptions, activeScenario, studentSwitch, SYNC_NOW, noProjectsSwitch, descriptionFor } = ctx;
  // folders:set-description, as folders.rename writes the nickname.
  const folders = {
    // The default-folder dropdown and header switcher read this list.
    list: async () => [
      { path: '/home/you', nickname: 'Home', addedAt: 0, exists: true },
      { path: '/home/you/projects/econ-201', nickname: 'Econ 201', addedAt: 0, exists: true },
      { path: '/home/you/projects/thesis', nickname: 'Thesis', addedAt: 0, exists: true },
      { path: '/home/you/code/youcoded', nickname: 'youcoded', addedAt: 0, exists: true },
    ],
    rename: async () => ({ ok: true }),
    // The removed project leaves the fake index too (the real service keeps a synced one off).
    remove: async (path: string) => { removedProjects.add(path); return true; },
    setDescription: async (path: string, description: string) => {
      descriptions[path] = description.trim() || null;
      return { ok: true };
    },
  };
  // Project View's Conversations tab reuses the Resume browser's past sessions so they cannot disagree.
  // Student: live sessions in the folder count too; a second past "econ" row would break the one-result
  // search the promo films.
  const goneSwitch = typeof location !== 'undefined' && new URLSearchParams(location.search).has('gone');
  const GONE_PATH = '/home/destin/Documents/thesis-old';
  const goneChats = [['Tidy the reference list', 20, 4096], ['What did the second reader say?', 180, 5120]].map(([name, minutes, size], i) => ({
    sessionId: `wb-gone-${i}`, name: name as string, projectSlug: 'thesis-old', projectPath: GONE_PATH, lastModified: Date.now() - (minutes as number) * 60_000, size: size as number,
  }));
  const conversationsIn = (projectPath: string) => {
    if (goneSwitch && projectPath === GONE_PATH) return goneChats;
    // In `stress` the first project holds every past row, so its tab reaches `?stressRows=`. It returns
    // before the student merge: the two are never combined.
    if (activeScenario === 'stress' && projectPath === artifactProjects()[0].path) {
      return store.getState().past.map((p) => ({ ...p, projectPath, projectSlug: projectPath.split('/').pop()! }));
    }
    const past = store.getState().past
      .filter((p) => p.projectPath === projectPath);
    if (!studentSwitch) return past;
    const live = store.getState().sessions
      .filter((x: any) => x.cwd === projectPath && !past.some((p) => p.name === x.name))
      .map((x: any) => ({
        sessionId: x.id, name: x.name, projectSlug: projectPath.split('/').pop()!, projectPath,
        lastModified: Date.now() - 30 * 60_000, size: 2048, provider: x.provider,
      }));
    return [...live, ...past];
  };
  // In `stress` the first project's file list also reaches stressRowCount(). Every name contains "e" so
  // the sweep's one-letter search matches all rows.
  const stressFiles = (): ArtifactRecord[] => Array.from({ length: stressRowCount() }, (_, i) => {
    const path = `stress-files/stress-file-e-${i}.md`;
    return {
      id: path, path, kind: 'internal' as const, absolutePath: null,
      lastModified: new Date(SYNC_NOW - i * 60_000).toISOString(),
      status: 'active' as const, versions: [], comments: [], tags: [], discovered: true,
    };
  });
  const filesIn = (projectId: string): ArtifactRecord[] => {
    if (activeScenario === 'stress' && projectId === artifactProjects()[0].path) {
      return [...allFiles(projectId), ...stressFiles()];
    }
    return studentSwitch ? studentAllFiles(projectId) : allFiles(projectId);
  };
  const project = {
    listConversations: async (projectPath: string) => ({
      ok: true,
      conversations: conversationsIn(projectPath),
    }),
    listContext: async (projectPath: string) => ({
      ok: true,
      groups: studentSwitch ? studentContextGroups(projectPath) : contextGroups(projectPath),
    }),
    readContextFile: async (_root: string, absolutePath: string) => {
      // `?yours=`: the every-project file that is not there yet, or cannot be read.
      const yours = absolutePath.endsWith('/.claude/CLAUDE.md') && typeof location !== 'undefined' ? new URLSearchParams(location.search).get('yours') : null;
      if (yours === 'unreadable') return { ok: false, error: `EACCES: permission denied, open '${absolutePath}'` };
      return { ok: true, content: yours === 'none' ? '' : ARTIFACT_CONTENT[absolutePath.split('/').pop() ?? ''] ?? `# ${absolutePath}\n` };
    },
    writeContextFile: async () => ({ ok: true }),
    repoInfo: async () => ({ ok: true, branch: 'master', dirty: false }),
  };
  // Fakes over the real chatsearch:* channels so every card state shows without an index. resolve() uses
  // fixtures/chatsearch.ts; read() fabricates a transcript and fails for CS_ERR_READ.
  const CHAT_TURNS: [string, string, string?][] = [
    ['the chat jumps to the bottom while I am reading older messages',
     'Reproduced. The scroll container re-pins to the end on every transcript event, not just on a new turn.\n\n```ts\nif (atBottomRef.current) scrollToEnd();\n```\n\nThe flag is read before the new rows are measured, so a tall row lands after the check and the view snaps.',
     'Let me reproduce that before I guess at it.'],
    ['so the fix is to measure after paint?',
     'Yes — move the read into a layout effect that runs after the rows exist, and only re-pin when the user was genuinely within a few pixels of the end.'],
    ['does that break the "new message" jump when I AM at the bottom?',
     'No. That path still fires; it just fires with a correct measurement. I added a test that scrolls up 400px, appends a tall message and asserts the offset did not move.',
     'Checking the other direction now.'],
    ['what about the terminal view, same container?',
     'Different one, and it already measures after paint. I checked the other three scrolling surfaces too — the drawer list and the file view use the shared hook, so they inherit the fix.'],
    ['ok. anything else you noticed while you were in there',
     'One thing worth knowing: the fade at the top and bottom of the list is painted by the scroll container itself, so any surface that adds its own padding loses it. Nothing is broken today; it is just a trap for the next change.',
     'Nothing that changes the fix. One thing worth writing down, though.'],
    ['fine, leave it. run the tests',
     'All 41 in that file pass, plus the new one. Types and lint are clean.'],
  ];
  // The student persona's conversation (`&student=1`): coding chat under its title reads as a mistake on
  // camera. Same shape as CHAT_TURNS.
  const STUDENT_TURNS: [string, string, string?][] = [
    ['what is on the econ midterm?',
     'Chapters 4 to 7: elasticity, consumer choice, production costs and perfect competition. The syllabus says half the marks are short graphs.',
     'Let me check the syllabus first.'],
    ['which one should I study first',
     'Elasticity. It shows up in the other three chapters, and your problem set 3 answers had the most corrections there.'],
    ['explain elasticity like I have five minutes',
     'It is how much people change what they buy when the price changes. If a small price rise makes sales drop a lot, demand is elastic. If sales barely move, it is inelastic.'],
    ['make me three practice questions',
     'Done — they are in midterm-practice.md, each with a graph to sketch and the answer on the next page.',
     'Pulling the examples from your lecture notes.'],
    ['ask about the demand curve on Thursday',
     'Added to your note for this conversation, so it shows under All Sessions.'],
  ];
  // `?contentSearch=building` keeps saying older chats are still being read. Matches come from the same lines the
  // fake previews show, so opening a result lands on them.
  const chatsearch = {
    search: async (query: string) => {
      const building = new URLSearchParams(window.location.search).get('contentSearch') === 'building';
      const matcher = createContentMatcher(query);
      const turns = studentSwitch ? STUDENT_TURNS : CHAT_TURNS;
      const past = store.getState().past;
      if (matcher) {
        turns.forEach(([ask], i) => {
          // A spread of rows, not the first ones, so results from inside chats visibly sit below name matches.
          const row = past[(i * 2 + 1) % past.length];
          if (row) matcher.add('claude', { conversationId: row.sessionId, turn: i + 1, ts: new Date(row.lastModified).toISOString(), text: ask });
        });
      }
      return { ok: true as const, hits: matcher?.results() ?? [], building };
    },
    resolve: async (shortIds: string[]) => ({ ok: true as const, results: shortIds.map(resolveFixture) }),
    read: async (req: { provider: string; id: string; before?: number }) => {
      if (req.id === CS_ERR_READ) return { ok: false as const, error: "EACCES: permission denied, open '/home/destin/YouCoded/Personal/Conversations/claude/transcripts/youcoded/ee0011aa.jsonl'" };
      // 24 fake turns as real transcript events, the shape chatsearch:read returns. A third line adds a
      // lead-in, tool calls, then the answer, so a tool group shows. Readable text, so a preview can be judged.
      const sessionId = `preview:${req.id}`;
      // Stress scales TOTAL, not the page size: it deepens paging rather than growing the first load.
      const TOTAL = activeScenario === 'stress' ? stressRowCount() : 24;
      const PAGE = 10;
      const turnsFor = studentSwitch ? STUDENT_TURNS : CHAT_TURNS;
      const eventsFor = (i: number) => {
        const [ask, answer, lead] = turnsFor[i % turnsFor.length];
        const t = Date.now() - (TOTAL - i) * 60_000;
        const ev = (type: string, n: string, data: Record<string, unknown>) =>
          ({ type, sessionId, uuid: `${req.id}-${i}-${n}`, timestamp: t, data });
        const out = [ev('user-message', 'u', { text: ask })];
        if (lead) {
          out.push(ev('assistant-text', 'l', { text: lead }));
          const tools: [string, Record<string, unknown>, string][] = [
            ['Read', { file_path: '/home/destin/youcoded-dev/youcoded/desktop/src/renderer/components/ChatView.tsx' }, '1  import React from \'react\';'],
            ['Grep', { pattern: 'useStickToBottom', path: 'src/renderer' }, 'src/renderer/components/ChatView.tsx'],
            ['Bash', { command: 'npx vitest run tests/chat-scroll.test.tsx', description: 'Run the scroll tests' }, 'Tests  41 passed (41)'],
          ];
          tools.forEach(([name, input, result], k) => {
            out.push(ev('tool-use', `t${k}`, { toolUseId: `${req.id}-${i}-${k}`, toolName: name, toolInput: input }));
            out.push(ev('tool-result', `r${k}`, { toolUseId: `${req.id}-${i}-${k}`, toolResult: result }));
          });
        }
        out.push(ev('assistant-text', 'a', { text: answer }));
        out.push(ev('turn-complete', 'c', { stopReason: 'end_turn' }));
        return out;
      };
      // A turn index here, a byte offset in the real reader; opaque to the pane.
      const end = Math.min(req.before ?? TOTAL, TOTAL);
      const start = Math.max(0, end - PAGE);
      const events = [];
      for (let i = start; i < end; i++) events.push(...eventsFor(i));
      return {
        ok: true as const,
        events,
        cursor: start > 0 ? { path: `wb:${req.id}`, offset: start, sizeAtRead: 0 } : null,
        hasMore: start > 0,
      };
    },
  };
  // `&projects=many`: twelve more folders, one "Folder missing".
  const manyProjectsSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('projects') === 'many';
  const MANY_PROJECTS = [
    ['Econ 201', '/home/destin/school/econ-201', 'Problem sets and the midterm study guide.'],
    ['Thesis (old copy)', '/home/destin/Documents/thesis-old', null, true],
    ['Budget 2026', '/home/destin/Documents/budget-2026', null],
    ['Wedding planning', '/home/destin/Documents/wedding', 'Guest list, vendors, the seating chart.'],
    ['Garden', '/home/destin/Documents/garden', null],
    ['Job search', '/home/destin/Documents/job-search', 'Cover letters and the tracker.'],
    ['Photos 2025', '/home/destin/Pictures/2025', null],
    ['Book club', '/home/destin/Documents/book-club', null],
    ['Taxes', '/home/destin/Documents/taxes', null],
    ['Recipes archive', '/home/destin/Documents/recipes-archive', null],
    ['Side project', '/home/destin/code/side-project', 'A tiny weather app.'],
    ['Notes', '/home/destin/Documents/notes', null],
  ] as const;
  const manyProjects = (withCounts: boolean) => MANY_PROJECTS.map(([name, path, description, missing], i) => ({
    id: path, name, path, lastIndexed: '', lastSession: null, contentTypes: [] as ('artifacts' | 'conversations')[],
    stats: { artifactCount: 0 }, description,
    ...(missing ? { missing: true } : {}),
    ...(withCounts && !missing ? { fileCount: (i * 7) % 40, conversationCount: i % 4 } : {}),
  }));
  // Paths "removed" through folders.remove this page load (see `folders` below).
  const removedProjects = new Set<string>();
  // The model picker shows only favourites, kept in localStorage (no channel to fake), so seed four on
  // first boot. Only written when absent. Keys are `${providerId}:${modelId}` from fixtures/providers.ts.
  try {
    const FAV_KEY = 'youcoded-model-favorites';
    if (typeof localStorage !== 'undefined' && localStorage.getItem(FAV_KEY) === null) {
      localStorage.setItem(FAV_KEY, JSON.stringify([
        'pv-openrouter:anthropic/claude-sonnet-4-6',
        'pv-openrouter:deepseek/deepseek-v3.2',
        'pv-openrouter:x-ai/grok-4',
        'pv-openrouter:openai/gpt-5',
      ]));
    }
  } catch { /* benign: storage blocked, so the picker opens empty */ }
  // Without these, Project View and the panel are empty: `[]` is not `{ ok, projects }`. Edits are kept in
  // memory only.
  const EDITED_ARTIFACTS = new Map<string, string>();
  const EDITED_MTIME = new Map<string, number>();
  // `?connection=remote&remoteFiles=refused`: the host refuses every file channel. Otherwise remote mode
  // lists and previews, and answers too-large over the phone's ceiling.
  const remoteFilesSwitch = typeof location !== 'undefined'
    ? new URLSearchParams(location.search).get('remoteFiles') : null;
  const refuseAsToday = (channel: string): Promise<never> => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(REMOTE_UNSUPPORTED_EVENT, {
        detail: { channel, feature: remoteFeatureName(channel), message: remoteUnsupportedMessage(channel) },
      }));
    }
    return Promise.reject(new Error(`remote-unsupported: ${channel}`));
  };
  const filesRefused = () => remoteFilesSwitch === 'refused';
  // `&filesLocked=1`: a folder that refuses to open.
  const lockedSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('filesLocked') === '1';
  // Pretend files beside fixture rows for the nearby search: one found by short path, and `summary.md` in
  // two folders.
  const NEARBY_DISK_FILES = [
    '/tmp/youcoded-scratch/latency-chart-before.png',
    '/tmp/youcoded-scratch/summary.md',
    '/home/you/Projects/community-garden/summary.md',
  ];
  // 24 MB: over the phone's 10 MB image/PDF ceiling, under the desktop's 50 MB. Remote mode only, so
  // desktop lists keep their row count.
  const REMOTE_BIG_PDF = {
    id: 'a-annual-report-pdf', path: 'docs/reports/annual-report.pdf', kind: 'internal' as const,
    absolutePath: null, lastModified: Date.now() - 3 * 3600_000, status: 'active' as const,
    versions: [{ id: 'wb-1', kind: 'create', at: Date.now() - 3 * 3600_000 }], comments: [], tags: [],
  };
  const REMOTE_BIG_PDF_BYTES = 24 * 1024 * 1024;
  const withRemoteRows = <T extends { id: string }>(rows: T[]): T[] =>
    isRemoteMode() ? [...rows, REMOTE_BIG_PDF as unknown as T] : rows;
  const artifacts = {
    listProjectsIndex: async (opts?: { withCounts?: boolean }) => ({
      ok: true,
      // Descriptions edited in-session override the seeds.
      projects: noProjectsSwitch ? [] : (studentSwitch
        ? (opts?.withCounts ? studentProjectsWithCounts((path) => conversationsIn(path).length) : studentProjects())
        : [...(opts?.withCounts ? projectsWithCounts() : artifactProjects()), ...(manyProjectsSwitch ? manyProjects(!!opts?.withCounts) : [])])
        .filter((p) => !removedProjects.has(p.path))
        // beside projects from other devices (`?away=`), these need a last use for the list to be sorted by; the fourth is unknown
        .map((p, i) => (new URLSearchParams(location.search).has('away') && i < 3 ? { ...p, usedAt: Date.now() - [0, 1, 3][i] * 86_400_000 } : p))
        // `?long=1`: the longest rows the list has to survive
        .map((p, i) => (new URLSearchParams(location.search).has('long') && i === 2 ? { ...p, name: 'Quarterly newsletter drafts and mailing lists for the neighbourhood association', path: '/home/destin/Documents/Volunteering/Neighbourhood association/Newsletters/2026/Drafts and mailing lists' } : p))
        .map((p) => ({ ...p, description: descriptionFor(p.path, p.description) })),
    }),
    // Student: every session's drawer lists the Econ 201 files.
    listSession: async (sessionId: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:list-session');
      // `?files=none`: a conversation that has touched no files, for the drawer's empty state.
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('files') === 'none') return { ok: true, artifacts: [] };
      return { ok: true, artifacts: withRemoteRows(studentSwitch ? studentSessionFiles() : sessionArtifacts(sessionId)) };
    },
    listProject: async (projectId: string) => ({
      ok: true, artifacts: filesIn(projectId),
    }),
    listAllFiles: async (projectId: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:list-all-files');
      return { ok: true, files: withRemoteRows(filesIn(projectId)), truncated: false };
    },
    // artifacts:list-folder, paged by the same helper the renderer tests use
    // (shared/artifacts/folder-page.ts).
    listFolder: async (projectId: string, relDir: string, opts?: { sort?: 'name' | 'recent'; offset?: number; limit?: number; snapshot?: string; namesOnly?: boolean }) => {
      if (filesRefused()) return refuseAsToday('artifacts:list-folder');
      const dir = relDir.replace(/^\/+|\/+$/g, '');
      if (lockedSwitch && dir === 'Locked') return { ok: false, error: 'permission-denied' };
      const page = folderPageFromRecords(withRemoteRows(filesIn(projectId)), dir, opts);
      if (lockedSwitch && !dir && page.ok && !page.hasMore) {
        page.folders = [...page.folders, { name: 'Locked', path: 'Locked', samples: [] }]
          .sort((x, y) => x.name.localeCompare(y.name));
        page.total += 1;
      }
      return page;
    },
    // artifacts:resolve-path, in read-service.ts's answer shapes, decided from the strings.
    resolvePath: async (projectRoot: string, filePath: string, sessionId?: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:resolve-path');
      const root = projectRoot.replace(/\/+$/, '');
      const abs = filePath.startsWith('/') ? filePath : `${root}/${filePath.replace(/^\.\//, '')}`;
      const rows = filesIn(projectRoot);
      const hit = rows.find((r) => (r.kind === 'internal' ? `${root}/${r.path}` : r.absolutePath) === abs);
      // The file the edit requests change, so their lines get their real numbers.
      if (!hit && abs === `${root}/src/components/Header.tsx`) {
        return { ok: true, artifact: { id: 'edit-ask-header', path: 'src/components/Header.tsx', kind: 'internal',
          lastModified: new Date().toISOString(), status: 'active', versions: [], comments: [], tags: [] } };
      }
      if (hit) return { ok: true, artifact: hit };
      // A pretend file beside a fixture row; the real host answers outside-project and the renderer records
      // it, but with no recorder here the record is answered directly.
      if (NEARBY_DISK_FILES.includes(abs)) {
        return { ok: true, artifact: { id: `nearby:${abs}`, path: abs.split('/').pop()!, kind: 'external', absolutePath: abs,
          lastModified: new Date().toISOString(), status: 'active', versions: [], comments: [], tags: [] } };
      }
      if (!abs.startsWith(`${root}/`)) return { ok: false, error: 'outside-project' };
      if (!sessionId || filePath.startsWith('/')) return { ok: false, error: 'not-found' };
      const segs = filePath.replace(/^\.\//, '').split('/');
      const dirs = new Set(rows.map((r) => r.absolutePath?.split('/').slice(0, -1).join('/')).filter((d): d is string => !!d));
      const want = segs.slice(0, -1).join('/');
      const elsewhere = [...dirs]
        .filter((d) => !want || d.endsWith(`/${want}`))
        .map((d) => `${want ? d.slice(0, -want.length - 1) : d}/${segs.join('/')}`)
        .filter((c) => NEARBY_DISK_FILES.includes(c));
      return { ok: false, error: 'not-found', searchedNearby: true, ...(elsewhere.length ? { elsewhere } : {}) };
    },
    // Save a copy to the phone: records the ask only, in the real answer shape.
    download: async (absolutePath: string) => {
      console.log('[workbench] artifacts.download', absolutePath);
      const name = absolutePath.split('/').pop() ?? absolutePath;
      return { ok: true, url: `http://workbench.invalid/download/token/${encodeURIComponent(name)}`, name, sizeBytes: 0 };
    },
    get: async (_projectRoot: string, artifactId: string, opts?: { full?: boolean }) => {
      if (filesRefused()) return refuseAsToday('artifacts:get');
      // `?versions=missing`: the file is gone from disk, and its earlier versions are still kept.
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('versions') === 'missing') {
        return { ok: true, content: null, orphan: true, binary: false, sizeBytes: 0 };
      }
      // An in-session edit wins over the seeded body, or Save would appear to do nothing.
      const edited = EDITED_ARTIFACTS.get(artifactId);
      if (edited !== undefined) {
        return { ok: true, content: edited, orphan: false, binary: false,
                 truncated: false, sizeBytes: edited.length, mtimeMs: EDITED_MTIME.get(artifactId) ?? 1 };
      }
      const content = ARTIFACT_CONTENT[artifactId];
      const asBinary = BINARY_FIXTURES[artifactId];
      if (asBinary !== undefined) {
        return { ok: true, content: null, orphan: false, binary: true,
                 truncated: false, sizeBytes: asBinary, mtimeMs: 1 };
      }
      if (content === undefined) {
        // A missing body answers orphan:true like the real handler, or the pane reads blank instead of "no
        // longer on disk".
        return { ok: true, content: null, orphan: true, binary: false, sizeBytes: 0 };
      }
      // Over-cap fixtures report a large pretend size. `full` is still refused above FULL_READ_MAX_BYTES, as
      // in main.
      const fake = OVERSIZE_FIXTURES[artifactId];
      // A phone gets too-large, not a prefix, for a big text file.
      if (isRemoteMode() && (fake ?? content.length) > REMOTE_TEXT_PREVIEW_MAX_BYTES) {
        return { ok: false, error: 'too-large', sizeBytes: fake ?? content.length, limitBytes: REMOTE_TEXT_PREVIEW_MAX_BYTES };
      }
      const grantFull = opts?.full === true && fake !== undefined && fake <= FULL_READ_MAX_BYTES;
      if (fake !== undefined && !grantFull) {
        return {
          ok: true, content: content.slice(0, content.lastIndexOf('\n', 400) + 1), orphan: false, binary: false,
          truncated: true, sizeBytes: fake, mtimeMs: 1,
        };
      }
      return {
        ok: true, content, orphan: false, binary: false, truncated: false,
        sizeBytes: fake ?? content.length, mtimeMs: 1,
      };
    },
    // The real shape also has conflict/refusal; with no second writer the mock only succeeds.
    save: async (
      _projectRoot: string, _projectId: string, _projectName: string,
      artifactId: string, content: string,
    ) => {
      const mtimeMs = Date.now();
      EDITED_ARTIFACTS.set(artifactId, content);
      EDITED_MTIME.set(artifactId, mtimeMs);
      return { ok: true, mtimeMs };
    },
    checkExistence: async () => ({ ok: true, missingIds: [] as string[] }),
    // `?versions=none|missing` for the other two states; a restore only answers.
    versions: async () => {
      const mode = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('versions');
      const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
      return {
        ok: true as const, missing: mode === 'missing', excluded: false,
        versions: mode === 'none' ? [] : [
          // `?versions=mesh`: one copy kept because another device's change arrived.
          ...(mode === 'mesh' ? [{ id: 'v4', at: ago(0.2), reason: 'other-device' as const, bytes: 4_300 }] : []),
          { id: 'v3', at: ago(0.5), reason: 'assistant' as const, bytes: 4_200, chatName: 'Tighten the launch brief' },
          { id: 'v2', at: ago(26), reason: 'before-restore' as const, bytes: 4_050 },
          { id: 'v1', at: ago(75), reason: 'assistant' as const, bytes: 24 * 1024 * 1024, tooLarge: true, chatName: 'Draft the launch plan for the spring community garden open day' },
          { id: 'v0', at: ago(200), reason: 'assistant' as const, bytes: 3_900 },
        ],
      };
    },
    restoreVersion: async () => ({ ok: true as const }),
    // Real shape: { ok, base64, mime } or { ok:false, reason }. Every image gets the sample PNG; non-images
    // are refused so the glyph fallback shows.
    readBinary: async (absolutePath: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:read-binary');
      const ext = absolutePath.split('.').pop()?.toLowerCase() ?? '';
      if (isRemoteMode() && absolutePath.endsWith(REMOTE_BIG_PDF.path) && REMOTE_BIG_PDF_BYTES > REMOTE_BINARY_PREVIEW_MAX_BYTES) {
        return { ok: false, error: 'too-large', sizeBytes: REMOTE_BIG_PDF_BYTES, limitBytes: REMOTE_BINARY_PREVIEW_MAX_BYTES };
      }
      if (ext === 'svg') {
        return { ok: true, base64: btoa(SAMPLE_SVG), mime: 'image/svg+xml' };
      }
      if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'].includes(ext)) {
        // The small sample is under the magnifier's 180px lens, so chart/screenshot paths get the large pattern.
        const name = absolutePath.split('/').pop()?.toLowerCase() ?? '';
        if (/chart|screenshot/.test(name)) {
          const detailed = makeDetailPngBase64();
          if (detailed) return { ok: true, base64: detailed, mime: 'image/png' };
        }
        return { ok: true, base64: SAMPLE_PNG_BASE64, mime: 'image/png' };
      }
      // `window.__workbenchSheet = 'after'` (set by the recording scene) swaps in the sorted workbook on
      // re-open.
      if (ext === 'xlsx') {
        // A two-tab workbook so cell comments can name their sheet.
        if (absolutePath.endsWith('q3-sales-by-rep.xlsx')) {
          return { ok: true, base64: SHEET_BY_REP, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
        }
        const after = (globalThis as any).__workbenchSheet === 'after';
        return { ok: true, base64: after ? SHEET_AFTER : SHEET_BEFORE,
                 mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
      }
      // A real Word document with real comments, for DocxView.
      if (absolutePath.endsWith('launch-brief.docx')) {
        return { ok: true, base64: DOC_LAUNCH_BRIEF,
                 mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
      }
      // The quick preview reads the same bytes the editor opens.
      if (ext === 'docx' || ext === 'pptx') {
        try {
          const name = absolutePath.split('/').pop() ?? '';
          const buf = new Uint8Array(await (await fetch(officeSampleUrl(OFFICE_EDITOR_ORIGIN, name))).arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          return { ok: true, base64: btoa(bin), mime: 'application/octet-stream' };
        } catch { return { ok: false, reason: 'not-an-image' }; }
      }
      if (ext === 'pdf') {
        const pdf = makeSamplePdfBase64();
        if (pdf) return { ok: true, base64: pdf, mime: 'application/pdf' };
      }
      return { ok: false, reason: 'not-an-image' };
    },
    searchContent: async (_root: string, query: string) => ({
      ok: true,
      matches: Object.entries(ARTIFACT_CONTENT)
        .filter(([, body]) => body.toLowerCase().includes(query.toLowerCase()))
        .map(([id]) => ({ artifactId: id })),
    }),
    watchProject: async () => ({ ok: true }),
    unwatchProject: async () => ({ ok: true }),
  };
  // Without `git` here, fileStatus() resolves `[]` and the "Review Changes" button never renders. Generic
  // on purpose: every file has one uncommitted edit and two commits; stage/commit are accepted, not modelled.
  const GIT_HUNK: StructuredPatchHunk = {
    oldStart: 12, oldLines: 6, newStart: 12, newLines: 7,
    lines: [
      ' export function useChatState(sessionId: string) {',
      '   const store = useChatStore();',
      '-  return store.get(sessionId);',
      '+  // WHY: a cached selector avoids re-rendering every session on one update.',
      '+  return useCachedSelector(store, sessionId);',
      ' }',
      ' ',
    ],
  };
  const GIT_LOG: GitLogEntry[] = [
    {
      sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e', shortSha: 'a1b2c3d',
      subject: 'chat: cache the per-session selector', authorDate: new Date(Date.now() - 86_400_000).toISOString(),
      counts: { added: 4, removed: 1 },
    },
    {
      sha: 'f6e5d4c3b2a1098765432109876543210fedcba', shortSha: 'f6e5d4c',
      subject: 'chat: initial session store', authorDate: new Date(Date.now() - 7 * 86_400_000).toISOString(),
      counts: { added: 96, removed: 0 },
    },
  ];
  let gitStagedCount = 0;
  const gitSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('git') : null;
  const gitError = gitSwitch === 'error';
  const gitClean = gitSwitch === 'clean';
  const gitSubs = new Set<() => void>();
  const gitFireChanged = () => gitSubs.forEach((cb) => cb());
  const git = {
    fileStatus: async (): Promise<GitFileStatusResult> => ({
      ok: true, isRepo: true, branch: 'session/ui-consistency-audit',
      counts: gitClean ? null : { added: 4, removed: 1 }, hasHistory: true, staged: gitStagedCount > 0, conflicted: false,
    }),
    fileReview: async (): Promise<GitFileReviewResult> => gitError ? ({
      // `?git=error`: the real handler's failure answer (ok:false with git's words), not a rejected call.
      ok: false, error: 'fatal: not a git repository (or any of the parent directories): .git', isRepo: true, branch: null,
      uncommitted: null, log: [], hasMore: false, stagedCount: 0, unmerged: [], mergeReady: false,
    }) : ({
      ok: true, isRepo: true, branch: 'session/ui-consistency-audit',
      // `?git=clean`: nothing uncommitted, so the review shows only history.
      uncommitted: gitClean ? null : {
        hunks: [GIT_HUNK], counts: { added: 4, removed: 1 }, staged: gitStagedCount > 0,
        untracked: false, inHead: true, binary: false, conflicted: false,
      },
      log: GIT_LOG, hasMore: false, stagedCount: gitStagedCount, unmerged: [], mergeReady: false,
    }),
    commitFileDiff: async (): Promise<GitCommitFileDiffResult> => ({ ok: true, hunks: [GIT_HUNK], binary: false }),
    stage: async (): Promise<GitOpResult> => { gitStagedCount = 1; gitFireChanged(); return { ok: true }; },
    unstage: async (): Promise<GitOpResult> => { gitStagedCount = 0; gitFireChanged(); return { ok: true }; },
    commit: async (): Promise<GitOpResult> => { gitStagedCount = 0; gitFireChanged(); return { ok: true }; },
    watch: async () => ({ ok: true }),
    unwatch: async () => ({ ok: true }),
    onChanged: (cb: () => void) => { gitSubs.add(cb); return () => { gitSubs.delete(cb); }; },
  };
  // fs:read-head for the attachment cards, canned per file kind; non-text is refused like the real one.
  const fs: Ns<'fs'> = {
    // The message box's "@" list and long-paste card.
    findFiles: async (_folder: string, query: string) => ({
      ok: true,
      files: rankFiles(['README.md', 'plan.md', 'budget.xlsx', 'venue-photos/front.jpg', 'notes/plan-meeting.md', 'notes/2026/plan-archive.txt', 'invoices/march.pdf'], query),
      truncated: false,
    }),
    savePastedText: async (text: string) => `/home/me/.cache/youcoded/pastes/youcoded-paste-${text.length}-abc123.txt`,
    places: async (foldersOnly?: boolean) => ({ places: PICKER_PLACES, recent: foldersOnly ? [] : PICKER_RECENT }),
    list: async (dir: string, foldersOnly?: boolean) => {
      const name = dir.split('/').pop() || dir;
      const entries = name === 'Pictures' ? PICKER_PICTURES : ['Recipes', 'School', 'Taxes', 'Travel', 'Website'].map((n, i) => pickerFolder(`${dir}/${n}`, 9 + i * 7));
      return { ok: true as const, path: dir, name, trail: `Home › ${name}`, entries: entries.filter((e) => e.isFolder || !foldersOnly), truncated: false };
    },
    search: async (query: string, dir?: string) => ({
      ok: true as const, path: dir ?? '/home/sam', name: 'Home', trail: 'Home', truncated: false,
      entries: PICKER_PICTURES.filter((e) => e.name.toLowerCase().includes(query.toLowerCase())).map((e) => ({ ...e, folder: 'Home › Pictures' })),
    }),
    readHead: async (filePath: string, maxBytes?: number) => {
      const cap = Math.min(READ_HEAD_MAX_BYTES, Math.max(1, maxBytes ?? READ_HEAD_DEFAULT_BYTES));
      const kind = previewKind(filePath);
      const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
      let text: string | null = null;
      if (kind === 'markdown') text = WORKBENCH_MARKDOWN_HEAD;
      else if (kind === 'text') text = WORKBENCH_TEXT_HEADS[ext] ?? WORKBENCH_TEXT_HEADS.txt;
      if (text === null) return { ok: false as const, error: 'binary' };
      return { ok: true as const, text: text.slice(0, cap), truncated: text.length > cap };
    },
  };
  // `?chatImport=wrong|found|importing`: the states of "Import chats from ChatGPT or Claude".
  const importSwitch = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('chatImport') : null;
  const importCounts = { source: 'chatgpt' as const, found: 420, already: 8, unreadable: 3, empty: 0 };
  const chatImport = {
    pick: async () => '/home/you/Downloads/chatgpt-export.zip',
    run: (_path: string, dryRun: boolean) => {
      if (importSwitch === 'wrong') return Promise.resolve({ ok: false as const, error: 'not-export' as const });
      if (!dryRun && importSwitch === 'importing') return new Promise<never>(() => {});
      return Promise.resolve({ ok: true as const, cancelled: false as const, counts: importCounts, imported: dryRun ? 0 : 412, folder: '/home/you/YouCoded/Imported chats' });
    },
    progress: async () => ({ percent: 41, chats: 170 }),
    cancel: async () => {},
  };
  return { chatsearch, artifacts, project, folders, fs, git, chatImport };
}
