// Folders the Mesh carries for the app itself, which are not the person's projects (service.ts #listedProjects).
/** The personal Pages folder (~/YouCoded/Personal/Pages). One fixed id on every device: devices that carry it find each other by it. */
export const PERSONAL_PAGES_ID = 'personal-pages';
/** The person's own files in ~/YouCoded/Personal; the app's folders there are left out (sync-spaces/personal-folders.ts). */
export const PERSONAL_FILES_ID = 'personal-files';
export const INTERNAL_PROJECT_IDS: ReadonlySet<string> = new Set([PERSONAL_PAGES_ID, PERSONAL_FILES_ID]);
