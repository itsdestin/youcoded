// Importing past chats from a ChatGPT or Claude export (main/chat-import, ImportChatsModal).

export type ChatImportSource = 'chatgpt' | 'claude';

/** The folder the chats go into. Sync's "Turn on sync" knows it by this name. */
export const IMPORTED_CHATS_FOLDER = 'Imported chats';

/** Why a file could not be imported; the window has one sentence for each. */
export type ChatImportError =
  | 'not-export'   // not a zip, or nothing in it that looks like a ChatGPT/Claude conversations file
  | 'damaged'      // truncated or corrupt: download it again
  | 'too-big'
  | 'encrypted'
  | 'disk'         // could not write the folder
  | 'failed';

export interface ChatImportCounts {
  source: ChatImportSource;
  /** Chats with something to read. */
  found: number;
  /** Of those, ones an earlier run already brought in. */
  already: number;
  unreadable: number;
  empty: number;
}

export type ChatImportResult =
  | { ok: true; cancelled: false; counts: ChatImportCounts; imported: number; folder: string }
  | { ok: true; cancelled: true; imported: number; folder: string }
  | { ok: false; error: ChatImportError; detail?: string; /** Chats written before it failed. */ imported?: number };

export interface ChatImportProgress {
  /** 0 to 100, by how much of the file has been read. */
  percent: number;
  /** Chats read so far. */
  chats: number;
}

export interface ChatImportChannelTypes {
  'chat-import:pick': { request: void; response: string | null };
  /** `dryRun` only counts. The answer arrives when the whole file has been read. */
  'chat-import:run': { request: { filePath: string; dryRun: boolean }; response: ChatImportResult };
  'chat-import:progress': { request: void; response: ChatImportProgress | null };
  'chat-import:cancel': { request: void; response: void };
}

export interface ChatImportBridge {
  pick: () => Promise<string | null>;
  run: (filePath: string, dryRun: boolean) => Promise<ChatImportResult>;
  progress: () => Promise<ChatImportProgress | null>;
  cancel: () => Promise<void>;
}
