// The media tools for NATIVE sessions — thin adapters over the shared runner (main/media/runner.ts), so a native session and a
// Claude Code session (through the relay, task 5) get the same card, limit, ledger and result text.
//
// Conditional (CONDITIONAL_TOOL_NAMES), attached by harness-session.ts's syncMediaTools only when the host injected `services.media`,
// the session is not a specialist child (children have a fixed tool list and no card to show) and the profile is not a small
// model's simplified presentation. `permissionSubject: () => undefined` and the always-allowed set: the media card is the ONLY ask
// (a second permission card would double-ask; same precedent as the Browser).
//
import { z } from 'zod';
import { makerIds, soundMakerIds, videoMakerIds } from '../../media/catalog';
import { MAKE_PICTURE_DESCRIPTION, MAKE_PICTURE_SHORT, MAKE_SOUND_DESCRIPTION, MAKE_SOUND_SHORT, MAKE_VIDEO_DESCRIPTION, MAKE_VIDEO_SHORT } from '../../media/instructions';
import { defineTool } from './registry';
import type { NativeTool } from './types';

const ids = makerIds() as [string, ...string[]];

const MakePicture = defineTool({
  name: 'make_picture',
  description: MAKE_PICTURE_DESCRIPTION,
  shortDescription: MAKE_PICTURE_SHORT,
  inputSchema: z.object({
    prompt: z.string().describe('What the picture should show.'),
    maker: z.enum(ids).optional().describe('Which maker. Leave out for the user\'s last choice.'),
    aspect: z.enum(['1:1', '16:9', '9:16', '4:3', '3:4']).optional().describe('The shape. Default 1:1.'),
    edit_image: z.string().optional().describe('Path of a picture to edit instead of making a new one.'),
  }).strict(),
  permissionSubject: () => undefined,
  async execute(args, ctx) {
    const media = ctx.services?.media;
    if (!media) return { text: 'Making pictures is not available in this session.', isError: true };
    const r = await media.run({
      sessionId: ctx.sessionId, tool: 'make_picture', args: args as Record<string, unknown>, cwd: ctx.cwd,
      chatRowId: ctx.binding?.providerId ?? null, signal: ctx.signal,
    });
    return { text: r.text, ...(r.isError ? { isError: true } : {}) };
  },
});

const soundIds = soundMakerIds() as [string, ...string[]];
const MakeSound = defineTool({
  name: 'make_sound',
  description: MAKE_SOUND_DESCRIPTION,
  shortDescription: MAKE_SOUND_SHORT,
  inputSchema: z.object({
    text: z.string().describe('Exactly what the voice should say.'),
    maker: z.enum(soundIds).optional().describe('Which maker. Leave out for the user\'s last choice.'),
    voice: z.string().optional().describe('A voice name for that maker. Leave out for its default.'),
  }).strict(),
  permissionSubject: () => undefined,
  async execute(args, ctx) {
    const media = ctx.services?.media;
    if (!media) return { text: 'Making sounds is not available in this session.', isError: true };
    const r = await media.run({
      sessionId: ctx.sessionId, tool: 'make_sound', args: args as Record<string, unknown>, cwd: ctx.cwd,
      chatRowId: ctx.binding?.providerId ?? null, signal: ctx.signal,
    });
    return { text: r.text, ...(r.isError ? { isError: true } : {}) };
  },
});

const videoIds = videoMakerIds() as [string, ...string[]];
const MakeVideo = defineTool({
  name: 'make_video',
  description: MAKE_VIDEO_DESCRIPTION,
  shortDescription: MAKE_VIDEO_SHORT,
  inputSchema: z.object({
    prompt: z.string().describe('What the video should show and how it moves.'),
    maker: z.enum(videoIds).optional().describe('Which maker. Leave out for the user\'s last choice.'),
    aspect: z.enum(['16:9', '9:16']).optional().describe('The shape. Default 16:9.'),
    duration_sec: z.number().optional().describe('Length in seconds; rounded to what the maker allows. Default 8.'),
  }).strict(),
  permissionSubject: () => undefined,
  async execute(args, ctx) {
    const media = ctx.services?.media;
    if (!media) return { text: 'Making videos is not available in this session.', isError: true };
    // WHY it returns at once: the runner records the job and the app's poller finishes it minutes later, so the chat is never held up.
    const r = await media.run({
      sessionId: ctx.sessionId, tool: 'make_video', args: args as Record<string, unknown>, cwd: ctx.cwd,
      chatRowId: ctx.binding?.providerId ?? null, signal: ctx.signal,
    });
    return { text: r.text, ...(r.isError ? { isError: true } : {}) };
  },
});

let built: NativeTool[] | null = null;
export function mediaTools(): NativeTool[] { return (built ??= [MakePicture as NativeTool, MakeSound as NativeTool, MakeVideo as NativeTool]); }

/** Attach or remove the media tools on a session's tool map (idempotent both ways, run per buildAiTools like syncBrowserTools). */
export function syncMediaTools(toolByName: Map<string, NativeTool>, wanted: boolean): void {
  for (const t of mediaTools()) {
    if (!wanted) toolByName.delete(t.name);
    else if (!toolByName.has(t.name)) toolByName.set(t.name, t);
  }
}
