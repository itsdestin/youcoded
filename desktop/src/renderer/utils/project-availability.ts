// The ONLY mark on a chat whose project folder is not on this device (owner deck mesh-sync-talk-only-offer, 2026-12-10): " (Not Available)" after the project's name, wherever the name is shown
// (session cards, the session switcher, the Resume list). Its own tiny file so the screens that always load can use it without loading the Mesh's words. NEEDS the owner's wording pass.
export const NOT_AVAILABLE = '(Not Available)';
/** `name (Not Available)` when `missing`, else `name` unchanged. */
export const withAvailability = (name: string, missing: boolean | undefined): string => (missing ? `${name} ${NOT_AVAILABLE}` : name);
