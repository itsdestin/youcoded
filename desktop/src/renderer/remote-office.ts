import type { OfficeBridge } from '../shared/office-types';

/** The editor's address on the computer this screen is paired with (office-phone-door.ts). The phone apps' own page is not
 *  served by that computer, so the page's address says nothing about it. */
export function officeAtHost(office: Pick<OfficeBridge, 'open' | 'status'>, hostname: () => string): Pick<OfficeBridge, 'open' | 'status'> {
  const at = (port: number) => `http://${hostname()}:${port}`;
  return {
    open: async (path) => {
      const r = await office.open(path);
      return r.ok && r.phone ? { ...r, origin: at(r.phone.port), key: r.phone.key } : r;
    },
    status: async (projectRoot) => {
      const s = await office.status(projectRoot);
      return s.phonePort ? { ...s, editorOrigin: at(s.phonePort) } : s;
    },
  };
}
