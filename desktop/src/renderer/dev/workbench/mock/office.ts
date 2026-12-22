import { OFFICE_EDITOR_ORIGIN, OFFICE_FILES, officeFixtureName } from '../fixtures/office';
import type { OfficeBridge, OfficeFile, OfficeVersion } from '../../../../shared/office-types';

// Workbench fake: window.claude.office.

/** `window.claude.office` for the workbench — a fake HOST around the real editor (Task 6).
 *  The editor add-on itself is served by scripts/office-workbench-server.mjs on
 *  127.0.0.1:4717 (fixtures/office.ts); `open` hands out that origin, and `invoke` answers the
 *  editor's requests the way main would: `open_file` returns the fixture translated by the
 *  real x2t (the server runs main's own convert()), a save answers 'ok' and writes nothing.
 *  WHY a fake host that still runs x2t: the Office screens then show the real editor with real
 *  content, as Destin reviewed them. */
export function createOfficeMock(empty: boolean): OfficeBridge {
  const HOUR = 3_600_000;
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  // WHY `let` lists (card #143 design stage): Home's Rename, Make a copy and Remove from Recent
  // change them, and the next status answer must show it — as main's would.
  let recent: OfficeFile[] = empty ? [] : OFFICE_FILES.map((f, i) => ({ ...f, at: ago([0.4, 5, 30][i] * HOUR) }));
  // Files beyond Recent, so the "In <project>" list has something of its own to show (Recent's
  // files are not repeated there), and more than 12 of them, so "Show all" appears. They open the
  // fixture of their kind.
  const PROJ = '/home/you/Projects/community-garden';
  let projectFiles: OfficeFile[] = empty ? [] : [
    ...OFFICE_FILES.map((f, i) => ({ ...f, at: ago([26, 49, 75][i] * HOUR) })),
    { ...OFFICE_FILES[1], path: `${PROJ}/Volunteer rota.xlsx`, name: 'Volunteer rota.xlsx', at: ago(52 * HOUR) },
    { ...OFFICE_FILES[0], path: `${PROJ}/Grant report.docx`, name: 'Grant report.docx', at: ago(120 * HOUR) },
    ...['Seed order', 'Plot map', 'Compost schedule', 'Harvest log', 'Workshop flyer', 'Meeting notes March', 'Meeting notes April',
      'Budget 2027', 'Tool library', 'Rain barrel quote', 'Bee survey', 'Fall planting', 'Newsletter draft'].map((n, i) => {
      const f = OFFICE_FILES[i % 3];
      const name = `${n}${f.name.slice(f.name.lastIndexOf('.'))}`;
      return { ...f, path: `${PROJ}/archive/${name}`, name, folder: 'archive', at: ago((130 + i * 20) * HOUR) };
    }),
  ];
  const everywhere = () => [...recent, ...projectFiles];
  const withName = (f: OfficeFile, name: string): OfficeFile => ({ ...f, name, path: `${f.path.slice(0, f.path.lastIndexOf('/') + 1)}${name}` });
  let created = 0;
  return {
    status: async () => ({ available: true, recent, project: empty ? null : { name: 'community-garden', files: projectFiles } }),
    // MOCK_ONLY (card #143): Home's row actions, designed ahead of main (mock-only.ts).
    rename: async (path, newName) => {
      const f = everywhere().find((x) => x.path === path);
      if (!f) return { ok: false, message: "Office can't find this file." };
      if (/[\\/]/.test(newName)) return { ok: false, message: 'A name can’t contain / or \\.' };
      if (everywhere().some((x) => x.path !== path && x.folder === f.folder && x.name.toLowerCase() === newName.toLowerCase())) {
        return { ok: false, message: 'A file with that name is already in this folder.' };
      }
      const next = withName(f, newName);
      recent = recent.map((x) => (x.path === path ? next : x));
      projectFiles = projectFiles.map((x) => (x.path === path ? next : x));
      return { ok: true, file: next };
    },
    duplicate: async (path) => {
      const f = everywhere().find((x) => x.path === path);
      if (!f) return { ok: false, message: "Office can't find this file." };
      const dot = f.name.lastIndexOf('.');
      const copy = { ...withName(f, `${f.name.slice(0, dot)} (copy)${f.name.slice(dot)}`), at: new Date().toISOString() };
      projectFiles = [copy, ...projectFiles];
      return { ok: true, file: copy };
    },
    forgetRecent: async (path) => { recent = recent.filter((x) => x.path !== path); },
    create: async (kind) => {
      created += 1;
      const base = OFFICE_FILES.find((f) => f.kind === kind)!;
      const name = `${{ document: 'Untitled document', spreadsheet: 'Untitled spreadsheet', presentation: 'Untitled presentation' }[kind]}${created > 1 ? ` ${created}` : ''}${base.name.slice(base.name.lastIndexOf('.'))}`;
      return { ok: true, file: { ...base, path: `/home/you/Documents/${name}`, name, folder: 'Documents', at: new Date().toISOString() } };
    },
    pick: async () => OFFICE_FILES[0],
    // One token per file (not one 'wb' for all): two documents can be open at once, and the
    // token is how invoke knows which fixture the editor is asking for. The origin is the one
    // local server, so the frames are told apart by their window, as EditorFrame already does.
    open: async (path) => ({ ok: true, token: `wb:${path}`, origin: OFFICE_EDITOR_ORIGIN }),
    invoke: async (token, cmd) => {
      const path = token.slice('wb:'.length);
      const base = path.slice(path.lastIndexOf('/') + 1);
      switch (cmd) {
        case 'open_file': {
          const r = await fetch(`${OFFICE_EDITOR_ORIGIN}/fixtures/${encodeURIComponent(officeFixtureName(path))}`);
          if (!r.ok) throw new Error("Office couldn't open this file.");
          return r.text();
        }
        case 'write_editor_bin': case 'save_file': case 'save_changes': return 'ok';
        // Save As / Export (finish plan Task 2): main's handle for the chosen name, then where it went.
        case 'save_dialog': return `yc-save/${'0'.repeat(32)}/${base}`;
        case 'save_file_as': return { name: base, folder: 'Documents' };
        // Print (Task 3): the workbench has no print window; answer as a cancelled dialog does.
        case 'print_document': return {};
        // The rest answer as main's own defaults do (main/office/office-commands.ts).
        case 'get_current_path': return base;
        case 'recent_files_state': return { enabled: false, files: [] };
        case 'get_system_fonts': return '';
        case 'list_user_dictionaries': return { folders: [], refused: [] };
        case 'recovery_candidates': return [];
        default: return null;
      }
    },
    close: async () => {},
    // "Save a copy…" answers as main would for a failed save whose translation worked.
    saveCopy: async (_token, mode) => (mode === 'check' ? { ok: true, possible: true } : { ok: true, folder: 'Documents', path: '/home/you/Documents/Garden plan (copy).docx', ...(mode === 'again' ? { unchanged: true } : {}) }),
    versions: async () => {
      if (empty) return [];
      const v = (id: string, h: number, reason: OfficeVersion['reason']): OfficeVersion => ({ id, at: ago(h * HOUR), reason, bytes: 37_000 });
      return [v('v4', 0.1, 'autosave'), v('v3', 0.4, 'opened'), v('v2', 3, 'autosave'), v('v1', 26, 'opened')];
    },
    restore: async () => ({ ok: true }),
  };
}
