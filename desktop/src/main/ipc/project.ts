// project.ts — the Project View channels (project:*), one table entry each, served to the computer's
// windows and (for the reads) to a phone.
//
// A phone may use them for a folder the computer shows, never for a private file (`remoteGuard`).
import { promises as fs } from 'fs';
import { IPC } from '../../shared/backend-contract';
import { listConversations, repoInfo, listContextFiles, readContext } from '../project-read-service';
import { writeContextFile } from '../project-context';
import { everyProjectInstructionsPath } from '../harness/injection/project-instructions';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { defineChannel, type MainChannelDef } from './channel-def';
import { isVisitor, refuseUnknownRoot } from './file-gates';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';

/** The answer a phone has always been given when a read throws. */
const readFailure = (e: unknown) => ({ ok: false, error: String((e as Error)?.message ?? e) });

export const projectChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.PROJECT_LIST_CONVERSATIONS, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => (await refuseUnknownRoot(p?.projectPath, ctx)) ?? undefined,
    handler: ({ projectPath }) => listConversations(projectPath),
  }),
  defineChannel({
    name: IPC.PROJECT_REPO_INFO, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => (await refuseUnknownRoot(p?.projectPath, ctx)) ?? undefined,
    // A git remote address can carry a login: a phone gets it with that part removed.
    handler: async ({ projectPath }, ctx) => {
      const info: any = await repoInfo(projectPath);
      if (ctx.door === 'remote' && typeof info?.remoteUrl === 'string') info.remoteUrl = info.remoteUrl.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@\s]*@/i, '$1');
      return info;
    },
  }),
  defineChannel({
    name: IPC.PROJECT_LIST_CONTEXT, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => (await refuseUnknownRoot(p?.projectPath, ctx)) ?? undefined,
    handler: ({ projectPath }, ctx) => listContextFiles(projectPath, { refusePrivate: isVisitor(ctx) }),
  }),
  // Allow-listed to the discovered context set — project-context.ts refuses anything else.
  defineChannel({
    name: IPC.PROJECT_READ_CONTEXT_FILE, kind: 'handle',
    remoteOnError: readFailure,
    remoteGuard: async (p, ctx) => {
      if (typeof p?.absolutePath !== 'string') return { ok: false, error: 'bad-request' };
      // A context file that resolves to a denied file is refused for a phone.
      if (await isPhoneDeniedFile(p.absolutePath)) return { ok: false, error: KEPT_ON_COMPUTER };
      return (await refuseUnknownRoot(p.projectPath, ctx)) ?? undefined;
    },
    handler: ({ projectPath, absolutePath }) => readContext(projectPath, absolutePath),
  }),
  defineChannel({
    name: IPC.PROJECT_WRITE_CONTEXT_FILE, kind: 'handle',
    remoteGuard: async (p, ctx) => {
      if (typeof p?.absolutePath !== 'string' || typeof p?.content !== 'string') return { ok: false, error: 'bad-request' };
      if (await isPhoneDeniedFile(p.absolutePath)) return { ok: false, error: KEPT_ON_COMPUTER };
      // Editing the every-project file is remote access; bringing it into being is done on the computer.
      if (isVisitor(ctx) && canonicalize(p.absolutePath, null) === canonicalize(everyProjectInstructionsPath(), null)
        && !await fs.stat(p.absolutePath).then(() => true, () => false)) return { ok: false, error: 'not-a-context-file' }; // benign: missing is what is being asked
      return (await refuseUnknownRoot(p.projectPath, ctx)) ?? undefined;
    },
    handler: ({ projectPath, absolutePath, content }) => writeContextFile(projectPath, absolutePath, content),
  }),
];
