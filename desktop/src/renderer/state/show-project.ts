// Another screen asking for Projects to open on one folder. App opens the screen; ProjectView picks the folder.
export const SHOW_PROJECT_EVENT = 'youcoded:show-project';
let requested: string | undefined;

export function showProject(path: string): void {
  requested = path;
  window.dispatchEvent(new CustomEvent(SHOW_PROJECT_EVENT));
}

export function takeRequestedProject(): string | undefined {
  const path = requested;
  requested = undefined;
  return path;
}
