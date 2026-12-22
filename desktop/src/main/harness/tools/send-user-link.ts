// SendUserLink — the link-side mirror of SendUserFile: stateless, validates URLs;
// the renderer owns the Deliverables card.
//
// NOTHING here opens a link: a link would launch an external browser unasked, so
// `display` is accepted and ignored.
//
// A separate tool (not a `links` field) because the tiles differ, and it lets the
// renderer draw the same tile for Claude Code's MCP tool (main/claude-code-mcp.ts).
import { z } from 'zod';
import { defineTool } from './registry';
import { SEND_USER_LINK_BASE_DESCRIPTION, SEND_USER_LINK_TOOL } from '../../../shared/send-user-link';

// Shared with the Claude Code MCP tool. Says nothing about `display`: nothing
// opens a link yet.
export const SEND_USER_LINK_DESCRIPTION = SEND_USER_LINK_BASE_DESCRIPTION;

/** An unknown catch value's message, without a blind cast. */
function messageOf(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return 'not a URL';
}

export const SendUserLinkTool = defineTool({
  name: SEND_USER_LINK_TOOL,
  description: SEND_USER_LINK_DESCRIPTION,
  // Compact form for small local models.
  shortDescription: 'Hand finished URLs to the user as a Deliverables card. http:// and https:// only; localhost and LAN IPs are fine.',
  inputSchema: z.object({
    links: z.array(z.object({
      url: z.string().describe('The full URL to open — http:// or https://. localhost and LAN IPs are allowed.'),
      label: z.string().optional().describe('Optional short label shown on the tile instead of the bare URL.'),
    })).min(1),
    caption: z.string().optional().describe('One line of context for the links.'),
    status: z.enum(['normal', 'proactive']).optional().describe('Accepted for parity with SendUserFile; ignored.'),
    display: z.enum(['render', 'attach']).optional().describe('Accepted for parity with SendUserFile; ignored — a link is never opened for the user without their click.'),
  }).strict(), // .strict(): an unknown parameter is an error the model can fix, never silently dropped
  // Opens nothing; the user's click goes through openExternal's scheme allowlist.
  permissionSubject: () => undefined,
  async execute(args, ctx) {
    const problems: string[] = [];
    for (const link of args.links) {
      const raw = link.url;
      // Require an explicit http/https scheme: new URL() accepts odd strings.
      let parsed: URL;
      try {
        parsed = new URL(raw);
      } catch (err) {
        // Report the real parse reason (docs/error-message-standards.md).
        problems.push(`${raw}: ${messageOf(err)}`);
        continue;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        problems.push(`${raw}: only http:// and https:// URLs can be sent`);
        continue;
      }
    }
    if (problems.length) {
      // The whole call fails, or the model thinks the bad link arrived.
      return { text: `SendUserLink failed — nothing was sent:\n${problems.map((p) => `- ${p}`).join('\n')}`, isError: true };
    }
    const n = args.links.length;
    return { text: `Sent ${n} link${n === 1 ? '' : 's'} to the user.` };
  },
});