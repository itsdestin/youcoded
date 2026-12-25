// The typed commands YouCoded answers itself in an Antigravity chat; any other "/" goes to agy
// untouched. A short explicit list: the shared dispatcher knows Claude Code-only commands.
// Compact is agy's, sent by YouCoded so the chat shows the card; agy has no Clear.
const APP_COMMANDS: ReadonlySet<string> = new Set(['/usage', '/cost', '/compact', '/clear', '/reset', '/new']);

/** Always a card, from figures the screen already has, so no connection needed. */
export function isAgyUsageCard(message: string): boolean {
  return ['/usage', '/cost'].includes(message.trim().toLowerCase());
}

export function isAppCommandInAgyChat(message: string): boolean {
  return APP_COMMANDS.has(message.trim().split(/\s+/)[0].toLowerCase());
}
