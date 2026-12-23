// True only in official releases, so only they count in analytics. The release workflows rewrite this file
// (scripts/stamp-official-build.mjs), which refuses to run unless it finds this exact line.
export const OFFICIAL_BUILD: boolean = false;
