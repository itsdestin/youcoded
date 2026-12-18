// Folders the Mesh carries for the app itself, which are not the person's projects (service.ts #listedProjects).
/** The personal Pages folder (~/YouCoded/Personal/Pages). One fixed id on every device: devices that carry it find each other by it. */
export const PERSONAL_PAGES_ID = 'personal-pages';
export const INTERNAL_PROJECT_IDS: ReadonlySet<string> = new Set([PERSONAL_PAGES_ID]);
