// Request/response rows of the office:* channels (main/ipc/office.ts); ChannelTypes extends this. Every request is ONE
// object so both doors read the same shape. Answers come from OfficeBridge (office-types.ts). Pushes are not rows.
import type { OfficeBridge, OfficeKind } from './office-types';

// NonNullable: some bridge members are optional on old shims.
type Answer<K extends keyof OfficeBridge> = NonNullable<OfficeBridge[K]> extends (...a: any[]) => infer R ? Awaited<R> : never;
type Nothing = void;

export interface OfficeChannelTypes {
  'office:status': { request: { projectRoot: string | null }; response: Answer<'status'> };
  'office:create': { request: { kind: OfficeKind; projectRoot: string | null }; response: Answer<'create'> };
  'office:pick': { request: void; response: Answer<'pick'> };
  'office:open': { request: { path: string }; response: Answer<'open'> };
  'office:invoke': { request: { token: string; cmd: string; args: unknown }; response: unknown };
  'office:close': { request: { token: string }; response: Nothing };
  'office:versions': { request: { path: string }; response: Answer<'versions'> };
  'office:restore': { request: { path: string; versionId: string }; response: Answer<'restore'> };
  'office:save-copy': { request: { token: string; mode: 'check' | 'save' | 'again' | 'release'; data?: string }; response: Answer<'saveCopy'> };
  'office:rename': { request: { path: string; newName: string }; response: Answer<'rename'> };
  'office:duplicate': { request: { path: string }; response: Answer<'duplicate'> };
  'office:forget-recent': { request: { path: string }; response: Nothing };
  // The window's answers to main's pushes (fire-and-forget).
  'office:journal-done': { request: { id: string }; response: Nothing };
  'office:other-unsaved': { request: { names: string[] }; response: Nothing };
  'office:proceed': { request: void; response: Nothing };
  'office:dismiss': { request: void; response: Nothing };
  'office:comments-answer': { request: { id: string; result: unknown; token: string }; response: Nothing };
  'office:comments-changed': { request: { token: string }; response: Nothing };
}
