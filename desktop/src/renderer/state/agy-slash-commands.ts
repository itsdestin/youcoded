// Which typed commands YouCoded itself answers in an Antigravity chat. Everything else starting with "/" is agy's own command (or plain text)
// and is sent to agy untouched. WHY a short explicit list: the shared dispatcher also knows commands that only make sense for Claude Code.
// Compact is agy's own command, but YouCoded sends it itself so the chat can show the compacting card; Clear does not exist in agy at all.
const APP_COMMANDS: ReadonlySet<string> = new Set(['/usage', '/cost', '/compact', '/clear', '/reset', '/new']);

export function isAppCommandInAgyChat(message: string): boolean {
  return APP_COMMANDS.has(message.trim().split(/\s+/)[0].toLowerCase());
}
