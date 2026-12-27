// Where each kind of chat keeps its files under THIS process's home (a dev or rig instance has its own): the folders the app itself reads.
import path from 'path';
import os from 'os';
import { NativeHome } from '../native-home';
import { AGY_LANE_DIR } from '../agy/store';
import { MESH_CHAT_KINDS, type MeshChatKind } from '../../shared/mesh-chat-kind';
import { findChatFile } from './transcript-place';
import { realFs } from './store/fsio';

export const chatRootDirs = (): Array<{ runtime: MeshChatKind; dir: string }> => {
  const dirs: Record<MeshChatKind, string> = { 'claude-code': path.join(os.homedir(), '.claude', 'projects'), native: path.join(new NativeHome().root, 'sessions'), antigravity: path.join(new NativeHome().root, AGY_LANE_DIR) };
  return MESH_CHAT_KINDS.map((runtime) => ({ runtime, dir: dirs[runtime] }));
};

/** Is this chat's file on this computer? Needs no running Mesh. */
export const chatFileHere = async (kind: MeshChatKind, conversationId: string): Promise<boolean> => !!(await findChatFile(realFs, chatRootDirs(), `${kind}:${conversationId}`));
