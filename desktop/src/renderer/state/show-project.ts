// Another screen asking for Projects to open on one folder. App opens the screen; ProjectView picks the folder.
import { pathKey } from './sync-problems';

export const SHOW_PROJECT_EVENT = 'youcoded:show-project';
let requested: string | undefined;

let requestedBox: string | undefined;

export function showProject(path: string, opts?: { /** also open the project's sync box, where its fix is */ syncBox?: boolean }): void {
  requested = path;
  requestedBox = opts?.syncBox ? pathKey(path) : undefined;
  window.dispatchEvent(new CustomEvent(SHOW_PROJECT_EVENT));
}

export function takeRequestedProject(): string | undefined {
  const path = requested;
  requested = undefined;
  return path;
}

/** True once, for the project whose sync box was asked for. */
export function takeSyncBoxRequest(path: string): boolean {
  if (requestedBox !== pathKey(path)) return false;
  requestedBox = undefined;
  return true;
}
