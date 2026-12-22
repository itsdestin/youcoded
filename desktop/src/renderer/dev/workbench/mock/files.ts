import { APP_VERSION } from '../../../app-version';
import { FULL_READ_MAX_BYTES } from '../../../../shared/artifacts/editable-path-policy';
import { REMOTE_TEXT_PREVIEW_MAX_BYTES, REMOTE_BINARY_PREVIEW_MAX_BYTES } from '../../../../shared/remote-file-limits';
import { isRemoteMode } from '../../../platform';
import { REMOTE_UNSUPPORTED_EVENT, remoteFeatureName, remoteUnsupportedMessage } from '../../../remote-unsupported';
import { previewKind } from '../../../../shared/artifacts/categorization';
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

// artifactId -> pretend on-disk size, for exercising the over-cap artifact
// states (partial-view banner, handoff) against the fake backend.
// artifactId -> pretend on-disk size for fixtures with no text body at all:
// the handler answers binary:true (never orphan), which is how a real
// unsupported format reaches the handoff view rather than "no longer on disk".
const BINARY_FIXTURES: Record<string, number> = {
  'a-clip-mp4': 18 * 1024 * 1024,
};

const OVERSIZE_FIXTURES: Record<string, number> = {
  'a-big-log': 8.4 * 1024 * 1024,     // under FULL_READ_MAX_BYTES -> offers "Load the whole file"
  'a-huge-dump': 500 * 1024 * 1024,   // above it -> no load action
};

// Canned file heads for the mock fs.readHead (attachment cards). The markdown
// one deliberately opens with a `##` heading plus bold and a list: the whole
// point of the preview is that those render as markup, not as literal text.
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
  // Real channel (folders:set-description) — the LOCAL-folder half of the same
  // field, faked here for the same reason, mirroring how
  // folders.rename already writes the nickname that becomes the display name.
  const folders = {
    // Assistant settings → General's default-folder dropdown reads this list
    // (the same one the header's folder switcher shows). The catch-all's `[]`
    // left the dropdown with nothing but "Home directory".
    list: async () => [
      { path: '/home/you', nickname: 'Home', addedAt: 0, exists: true },
      { path: '/home/you/projects/econ-201', nickname: 'Econ 201', addedAt: 0, exists: true },
      { path: '/home/you/projects/thesis', nickname: 'Thesis', addedAt: 0, exists: true },
      { path: '/home/you/code/youcoded', nickname: 'youcoded', addedAt: 0, exists: true },
    ],
    rename: async () => ({ ok: true }),
    // Project switcher → Remove (backlog row 10): the project leaves the fake index too, so
    // the switcher can be seen without it — the real folders-service keeps a synced one off.
    remove: async (path: string) => { removedProjects.add(path); return true; },
    setDescription: async (path: string, description: string) => {
      descriptions[path] = description.trim() || null;
      return { ok: true };
    },
  };
  // Project View's Conversations and Context tabs. Conversations reuse the same
  // seeded past sessions the Resume browser shows, filtered by project, so the
  // two surfaces cannot disagree about what exists.
  // Promo (student=1): the LIVE sessions open in that folder count too, mapped
  // to the past-row shape. Econ 201 then holds two conversations (the "econ
  // midterm brief" past row and the open "econ study guide" tab) while the
  // Resume browser's search for "econ" still matches exactly one row — a
  // second past row in that folder would match by projectPath and break the
  // conversations beat's one-result search.
  const conversationsIn = (projectPath: string) => {
    // WHY (render-cost plan, Task 0 step 2b): in `stress` the FIRST project
    // (artifactProjects()[0], the youcoded repo) holds every past row, so its
    // Conversations tab reaches `?stressRows=` — the size of the freeze the plan
    // fixes. Filtering left it a third of the rows. The rows keep their own
    // sessionIds, so opening one still previews the same conversation the
    // Resume browser shows.
    // WHY this branch skips the `studentSwitch` live-session merge below (fix
    // round 1, review): `&scenario=stress&student=1` is not a combination any
    // scene or sweep uses — stress drives the render-cost sweep, student drives
    // the promo persona — so the two are not meant to combine and this early
    // return never needs to.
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
  // Files tab (fix round 1, render-cost plan Task 0, implementer concern 3):
  // in `stress` the FIRST project's file listing also reaches `stressRowCount()`
  // rows, same as its Conversations tab above — otherwise Files, search "e"
  // sweeps ~12 fixture files and proves nothing about the flat-results render
  // path at scale (Task 5 of the plan). Every generated name contains "e"
  // ("stress-file-e-N.md") so the one-letter search the sweep types matches
  // every row, not a filtered subset. `discovered: true` (no sidecar versions)
  // matches how `allFiles()`'s DISCOVERED half is shaped — same fixture shape,
  // just generated instead of hand-written.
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
    readContextFile: async (_root: string, absolutePath: string) => ({
      ok: true,
      content: ARTIFACT_CONTENT[absolutePath.split('/').pop() ?? ''] ?? `# ${absolutePath}\n`,
    }),
    writeContextFile: async () => ({ ok: true }),
    repoInfo: async () => ({ ok: true, branch: 'master', dirty: false }),
  };
  // Session references (spec 2026-08-10): the fake IPC pair backing the
  // Preview/Resume cards. The real chatsearch:* backend landed since, so these
  // are fakes over a REAL channel — kept so the tool gallery can show every row
  // state on demand without a live index. resolve() reuses the SAME fixture table the tool-gallery and
  // scenario fixtures reference by uuid, so a card built here shows exactly
  // the state its short id was chosen to demonstrate. read() fabricates a
  // fake transcript tail rather than reading anything real; CS_ERR_READ is
  // the one id wired to fail, so the "transcript unreadable" card state has
  // something to point at.
  // [user, assistant] pairs the fake transcript above cycles through.
  // [user, assistant] — and an optional THIRD entry, the sentence the assistant
  // said BEFORE it went off and ran tools. A turn that has one is emitted as
  // three messages (user, lead-in, answer) with the tool gap recorded on the
  // answer, which is the shape a real transcript actually has: the reader
  // counts an assistant's tool calls toward the gap before its NEXT message
  // (transcript-reader.ts), so a gap almost always sits between two things the
  // assistant said. Without a lead-in every gap here followed a USER message,
  // where the card cannot nest into a bubble — which made a fixed tool-gap
  // render look identical to the broken one (2026-09-10).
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
  // The student persona's conversation (`&student=1`, the promo film and site clips). WHY
  // (2026-09-10): the film opens "econ midterm brief" in the Resume preview, and the coding
  // chat above under that title read as a mistake on camera. Same shape as CHAT_TURNS.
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
  const chatsearch = {
    resolve: async (shortIds: string[]) => ({ ok: true as const, results: shortIds.map(resolveFixture) }),
    read: async (req: { provider: string; id: string; before?: number }) => {
      if (req.id === CS_ERR_READ) return { ok: false as const, error: "EACCES: permission denied, open '/home/destin/YouCoded/Personal/Conversations/claude/transcripts/youcoded/ee0011aa.jsonl'" };
      // 24 fake turns as REAL transcript events — the shape chatsearch:read
      // returns since 2026-09-16, so the preview replays them through the chat
      // reducer exactly as it does a real page. A turn with a third line gets a
      // short sentence, a few tool calls, then the answer, so the preview shows
      // a real tool group (tests/mock-shim.test.ts, transcript fixture).
      //
      // The turns cycle through CHAT_TURNS rather than printing filler. WHY
      // (2026-09-10): a human reads this text to judge whether the preview
      // tells them which conversation it is. The words are invented; nothing
      // here is read off disk.
      const sessionId = `preview:${req.id}`;
      // WHY stress scales TOTAL (fix round 1, render-cost plan Task 0 concern 3):
      // a long conversation needs to exist for the preview's paging to have
      // something real to page through. PAGE stays fixed — SessionPreviewPane.tsx
      // reads one page per `chatsearch:read` call and pages backwards only as
      // the reader scrolls (never "load everything"), so a bigger TOTAL alone
      // does NOT grow the DOM-size sweep's first-load count; it grows `hasMore`
      // depth instead. Recorded honestly in the sweep table, not raised here.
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
      // `before` is a turn index here; the real reader uses a byte offset.
      // Either way it is opaque to the pane, which only hands it back.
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
  // `&projects=many` (project switcher, backlog row 10): twelve more plain folders, one of
  // them moved away on disk ("Folder missing"), so a long list and the missing state show.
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
  // Promo (model beat): the model picker shows ONLY favourites until you type
  // (components/model/ModelPicker.tsx), and it keeps them in localStorage under
  // this key — there is no IPC channel to fake. A fresh headless-Chrome profile
  // has none, so the picker would open on "No favourites yet". Seed four models
  // from four companies the first time this origin boots; a reviewer who
  // un-stars one keeps their change (the key is only written when absent).
  // Keys are `${providerId}:${modelId}` (ModelPicker's choiceKey); the models
  // are rows of fixtures/providers.ts, so they resolve to real catalog entries.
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
  } catch { /* storage blocked: the picker just opens on its empty state */ }
  // Project View and the artifact panel. Without these both render as empty
  // shells — the catch-all's `[]` is not `{ ok, projects }`, so every consumer
  // bails on the `res?.ok` guard and shows nothing. An empty surface is not a
  // reviewable mockup, which is the whole point of the workbench.
  // Bodies written by the artifact editor this session. Memory only, cleared by
  // a reload — the Workbench has no disk and must not pretend otherwise.
  const EDITED_ARTIFACTS = new Map<string, string>();
  const EDITED_MTIME = new Map<string, number>();
  // ── Remote access batch 3 mockups (questions deck 2026-09-10) ──
  // `?connection=remote&remoteFiles=refused` reproduces what a phone gets TODAY:
  // every file channel is refused by the host, the shim rejects, and one toast
  // names the feature. It is the "Before" of the file-reading deck, staged here
  // because master's workbench has no remote mode to shoot it in. Everything
  // else under `?connection=remote` is the "After": lists resolve, previews open,
  // and a file over the phone's preview ceiling answers too-large with its size.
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
  // `&filesLocked=1`: Project Files gets a folder that refuses to open (see
  // listFolder) — the only way to reach that error without a real disk.
  const lockedSwitch = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('filesLocked') === '1';
  // Pretend files on disk beside fixture rows, for card #40's nearby search:
  // one only there (a short path opens it), and `summary.md` in two folders
  // (the "more than one folder" note). Nothing lists them; only a tap finds them.
  const NEARBY_DISK_FILES = [
    '/tmp/youcoded-scratch/latency-chart-before.png',
    '/tmp/youcoded-scratch/summary.md',
    '/home/you/Projects/community-garden/summary.md',
  ];
  // A file only a phone would balk at: 24 MB is over the 10 MB image/PDF ceiling
  // but well under the desktop's 50 MB, so the same row previews fine at the
  // desk and shows the too-large card on the phone. Appended to the lists only in
  // remote mode so every desktop deck keeps its measured 9 rows.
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
      // MOCKUP: descriptions edited in-session override the seeded ones, so the
      // inline editor behaves like the real thing instead of snapping back.
      projects: noProjectsSwitch ? [] : (studentSwitch
        ? (opts?.withCounts ? studentProjectsWithCounts((path) => conversationsIn(path).length) : studentProjects())
        : [...(opts?.withCounts ? projectsWithCounts() : artifactProjects()), ...(manyProjectsSwitch ? manyProjects(!!opts?.withCounts) : [])])
        .filter((p) => !removedProjects.has(p.path))
        .map((p) => ({ ...p, description: descriptionFor(p.path, p.description) })),
    }),
    // Student mode: every session's drawer lists the Econ 201 session's files
    // (fixtures/artifacts.ts studentSessionFiles — why every session is there).
    listSession: async (sessionId: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:list-session');
      return { ok: true, artifacts: withRemoteRows(studentSwitch ? studentSessionFiles() : sessionArtifacts(sessionId)) };
    },
    listProject: async (projectId: string) => ({
      ok: true, artifacts: filesIn(projectId),
    }),
    listAllFiles: async (projectId: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:list-all-files');
      return { ok: true, files: withRemoteRows(filesIn(projectId)), truncated: false };
    },
    // artifacts:list-folder — one folder, a page at a time, carved from the
    // fixture rows by the same helper the renderer tests use
    // (shared/artifacts/folder-page.ts), because the workbench has no disk.
    // `&filesLocked=1` adds a folder the "system" refuses to open, so the
    // permission error can be reached and captured.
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
    // artifacts:resolve-path — one tapped chat path. Same answer shapes as the
    // real lookup (read-service.ts resolveArtifactPath): the fixture row whose
    // FULL path is exactly the tapped one, else outside-project / not-found
    // decided from the strings (the workbench has no disk to look at).
    resolvePath: async (projectRoot: string, filePath: string, sessionId?: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:resolve-path');
      const root = projectRoot.replace(/\/+$/, '');
      const abs = filePath.startsWith('/') ? filePath : `${root}/${filePath.replace(/^\.\//, '')}`;
      const rows = filesIn(projectRoot);
      const hit = rows.find((r) => (r.kind === 'internal' ? `${root}/${r.path}` : r.absolutePath) === abs);
      if (hit) return { ok: true, artifact: hit };
      // A pretend on-disk file beside a fixture row (card #40). The real host
      // answers outside-project here and the renderer records it; the workbench
      // has no recorder, so it answers the record directly — same open, same note.
      if (NEARBY_DISK_FILES.includes(abs)) {
        return { ok: true, artifact: { id: `nearby:${abs}`, path: abs.split('/').pop()!, kind: 'external', absolutePath: abs,
          lastModified: new Date().toISOString(), status: 'active', versions: [], comments: [], tags: [] } };
      }
      if (!abs.startsWith(`${root}/`)) return { ok: false, error: 'outside-project' };
      // Card #40's nearby search: the short path placed beside each fixture
      // row's folder, kept where the pretend disk has a file.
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
    // Batch 3, Q-7 (yes): save a copy to the phone. The real channel
    // (remote-download.ts) mints a short-lived link on the host and the shim
    // opens it; here it only records the ask, because a workbench has no bytes
    // to hand over. Same answer shape as the real one: { ok, url, name, sizeBytes }.
    download: async (absolutePath: string) => {
      console.log('[workbench] artifacts.download', absolutePath);
      const name = absolutePath.split('/').pop() ?? absolutePath;
      return { ok: true, url: `http://workbench.invalid/download/token/${encodeURIComponent(name)}`, name, sizeBytes: 0 };
    },
    get: async (_projectRoot: string, artifactId: string, opts?: { full?: boolean }) => {
      if (filesRefused()) return refuseAsToday('artifacts:get');
      // An in-session edit wins over the seeded body. Without this the artifact
      // editor was a dead end in the Workbench: Save had no handler at all, so
      // the panel snapped back to the fixture and the whole edit-a-file story
      // could not be shown, let alone recorded.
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
        // Honest miss rather than a fabricated body: the reader renders its
        // own missing-file state, which is a state worth being able to see.
        // orphan:true matches the real handler's not-found shape — without it
        // the tri-state read lifecycle would classify this as a resolved read
        // with no content (blank pane) instead of "no longer on disk".
        return { ok: true, content: null, orphan: true, binary: false, sizeBytes: 0 };
      }
      // Over-cap fixtures: report a pretend on-disk size far larger than the
      // body we serve, so the partial-view banner and the handoff states are
      // reachable in the Workbench without a real 8 MB file (spec §5).
      // `full` opts into a BIGGER read, not an unbounded one — main refuses it
      // above FULL_READ_MAX_BYTES, so the mock has to refuse it too or the
      // Workbench would show a state the real backend can never produce.
      const fake = OVERSIZE_FIXTURES[artifactId];
      // On a phone the host does not send a prefix of a big text file — it answers
      // too-large with the real size, and the phone offers Download (Q-6, Q-8).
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
    // Real handler shape (ipc-handlers.ts artifacts:save): { ok, mtimeMs } or a
    // conflict/refusal. The mock only ever succeeds — there is no second writer
    // in a Workbench, so a stale-mtime conflict is a state it cannot honestly
    // produce, and faking one would put a scary dialog in a recorded demo.
    save: async (
      _projectRoot: string, _projectId: string, _projectName: string,
      artifactId: string, content: string,
    ) => {
      const mtimeMs = Date.now();
      EDITED_ARTIFACTS.set(artifactId, content);
      EDITED_MTIME.set(artifactId, mtimeMs);
      return { ok: true, mtimeMs };
    },
    // Nothing is missing from disk here — every fixture "exists" by construction.
    checkExistence: async () => ({ ok: true, missingIds: [] as string[] }),
    // Image bytes for ArtifactThumbnail / ImageView. Real handler shape
    // (read-binary-access.ts): { ok, base64, mime } or { ok:false, reason }.
    // Every image path gets the same sample PNG — the workbench reviews the
    // CARD, not the picture. Non-images get an honest refusal so the glyph
    // fallback stays reviewable.
    readBinary: async (absolutePath: string) => {
      if (filesRefused()) return refuseAsToday('artifacts:read-binary');
      const ext = absolutePath.split('.').pop()?.toLowerCase() ?? '';
      // The 24 MB report: over the phone's image/PDF ceiling, so the phone gets
      // the too-large card with a Download button instead of a frozen tab.
      if (isRemoteMode() && absolutePath.endsWith(REMOTE_BIG_PDF.path) && REMOTE_BIG_PDF_BYTES > REMOTE_BINARY_PREVIEW_MAX_BYTES) {
        return { ok: false, error: 'too-large', sizeBytes: REMOTE_BIG_PDF_BYTES, limitBytes: REMOTE_BINARY_PREVIEW_MAX_BYTES };
      }
      // SVG is a vector source with no native resolution — the one format whose
      // magnified detail should stay perfectly sharp. Served as its own fixture
      // so that path is reviewable at all (it used to fall through to a refusal).
      if (ext === 'svg') {
        return { ok: true, base64: btoa(SAMPLE_SVG), mime: 'image/svg+xml' };
      }
      if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'].includes(ext)) {
        // The 96x64 sample is smaller than the 180px magnifier lens, which
        // suppresses itself on tiny sources — so it cannot review the zoom at
        // all. Chart/screenshot paths get a generated 1600x1000 pattern with 7px
        // text instead; everything else keeps the small sample, so the existing
        // thumbnail surfaces look exactly as they did.
        const name = absolutePath.split('/').pop()?.toLowerCase() ?? '';
        if (/chart|screenshot/.test(name)) {
          const detailed = makeDetailPngBase64();
          if (detailed) return { ok: true, base64: detailed, mime: 'image/png' };
        }
        return { ok: true, base64: SAMPLE_PNG_BASE64, mime: 'image/png' };
      }
      // Promo: the site session's spreadsheet. `window.__workbenchSheet = 'after'`
      // (set by the recording scene once the assistant's Edit card completes)
      // swaps in the sorted workbook; the viewer re-reads when its file is
      // re-opened, and the video cuts across that re-open.
      if (ext === 'xlsx') {
        // Doc comments mockup: a two-tab workbook, so cell comments can name
        // their sheet (fixtures/sheets/make-by-rep.mjs).
        if (absolutePath.endsWith('q3-sales-by-rep.xlsx')) {
          return { ok: true, base64: SHEET_BY_REP, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
        }
        const after = (globalThis as any).__workbenchSheet === 'after';
        return { ok: true, base64: after ? SHEET_AFTER : SHEET_BEFORE,
                 mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
      }
      // Doc comments mockup: a real Word document with real Word comments
      // (fixtures/docs/make.mjs), for DocxView's highlights and comment pane.
      if (absolutePath.endsWith('launch-brief.docx')) {
        return { ok: true, base64: DOC_LAUNCH_BRIEF,
                 mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
      }
      // Office (design stage): the fixture documents live on the editor add-on's
      // origin, so the quick preview reads the same bytes the editor opens.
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
  // Git surface (spec docs/archive/specs/2026-07-22-git-surface.md) — WHY this
  // exists (capture repair, 2026-09-24): `git` was never in NAMESPACES or
  // handWritten, so `window.claude.git.fileStatus()` fell through the outer
  // bridge's catch-all TWICE (once for the unknown namespace, once for the
  // unknown method — withCatchAll cannot tell a leaf channel from a nested
  // namespace) and resolved `[]`. `useGitFileStatus` reads `r?.ok` off that as
  // falsy and silently sets status to null, so the SessionDrawer footer's
  // "Review Changes" button — the only door into GitReviewView — could never
  // render in the workbench. Git file review had zero screenshots anywhere
  // for exactly this reason (completeness-screens.md, 2026-09-23 audit).
  // Deliberately GENERIC, not per-file: every file the drawer can open reads
  // as "one uncommitted edit, two commits of history" regardless of path —
  // real per-file git state would need a second fixture keyed to the
  // artifacts tree, which is more than a capture needs. Mutations (stage/
  // unstage/commit) are accepted but not modelled — GitReviewView refreshes
  // off `onChanged`/the same fixture, so the review stays legible afterward
  // rather than reflecting the specific action taken.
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
  const gitSubs = new Set<() => void>();
  const gitFireChanged = () => gitSubs.forEach((cb) => cb());
  const git = {
    fileStatus: async (): Promise<GitFileStatusResult> => ({
      ok: true, isRepo: true, branch: 'session/ui-consistency-audit',
      counts: { added: 4, removed: 1 }, hasHistory: true, staged: gitStagedCount > 0, conflicted: false,
    }),
    fileReview: async (): Promise<GitFileReviewResult> => ({
      ok: true, isRepo: true, branch: 'session/ui-consistency-audit',
      uncommitted: {
        hunks: [GIT_HUNK], counts: { added: 4, removed: 1 }, staged: gitStagedCount > 0,
        untracked: false, inHead: true, binary: false, conflicted: false,
      },
      log: GIT_LOG, hasMore: false, stagedCount: gitStagedCount,
    }),
    commitFileDiff: async (): Promise<GitCommitFileDiffResult> => ({ ok: true, hunks: [GIT_HUNK], binary: false }),
    stage: async (): Promise<GitOpResult> => { gitStagedCount = 1; gitFireChanged(); return { ok: true }; },
    unstage: async (): Promise<GitOpResult> => { gitStagedCount = 0; gitFireChanged(); return { ok: true }; },
    commit: async (): Promise<GitOpResult> => { gitStagedCount = 0; gitFireChanged(); return { ok: true }; },
    watch: async () => ({ ok: true }),
    unwatch: async () => ({ ok: true }),
    onChanged: (cb: () => void) => { gitSubs.add(cb); return () => { gitSubs.delete(cb); }; },
  };
  // fs:read-head — the first bytes of an attached file, for the composer's
  // attachment cards. Canned per file kind so the screenshot rig sees a REAL
  // rendered-markdown preview for the `composer-attachments` fixture
  // (/home/destin/Documents/design-notes.md) and something honest for the
  // rest; anything non-text gets the same refusal the real handler gives.
  const fs: Ns<'fs'> = {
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
  return { chatsearch, artifacts, project, folders, fs, git };
}
