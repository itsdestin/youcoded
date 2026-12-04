// Mesh project files (design 5.7, phase 4 groundwork). Public surface of the carrier; nothing here is started by any existing code.
//
// HOW THE SERVICE STARTS THIS (mesh/service.ts is the spine builder's, so it is described here and not edited):
//   1. After the link is up:   const files = new MeshFilesTransport({ deviceName, selfId: <this device's 32-hex id>, link, peers: () => <roster ids minus self and removed>, onEvent, log });
//      `link` is the real `Link` (it already has sendLive and sendDurable with these shapes).
//   2. Frame routing: in the link's onFrame, `if (MeshFilesTransport.handles(f.header.kind)) return files.handleFrame(f);` and make sure the link
//      `follow()`s each project's group (`project:<id>` by default; pass `groupFor` to hide ids behind the HMAC of design 6.3).
//   3. For each project that is turned on for THIS device: `const p = files.register(space, { projectId }); await files.init(space); await p.hello();`
//      and give the sync engine `files` as that space's SyncTransport (instead of GitTransport). Never both for one project.
//   4. The engine's existing timers then call push()/pull(), which run one `pump` (snapshot, import, merge, send). Wait about 2 s after the last edit.
//   5. Show `FilesEvent`s (refused, held, diverged, unsafe-outgoing...) to the user; `p.status()` lists what is waiting, `p.approve(tip)` / `p.decline(tip)`
//      answer a held update after the unlock prompt.
export { MeshFilesTransport, type FilesTransportOptions, type RegisterOptions } from './transport';
export { MeshProject, type FilesEvent, type FilesLink, type PumpResult, type ProjectOptions } from './project';
export { scanTree, parseLsTree, neverSyncRule, execRule, unsafeNameReason, NEVER_SYNC_INBOUND, EXEC_RULES } from './inbound';
export { KIND_TIP, KIND_CHUNK, FILES_KINDS } from './wire';
