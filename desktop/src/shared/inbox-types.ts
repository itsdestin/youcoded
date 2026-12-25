// The Inbox: one list, built by the computer (main/inbox/) and drawn by every screen. Types only.

/** 'elsewhere' is answered in the chat itself; its card only opens it. */
export type InboxKind = 'question' | 'permission' | 'plan' | 'elsewhere' | 'stopped' | 'finished' | 'working';

type InboxStopReason = 'offline' | 'limit' | 'cut-off' | 'crashed' | 'stuck' | 'error';

/** A chat that stopped by itself. Nothing produces these yet. */
export interface InboxStop {
  id: string;
  sessionId: string;
  conversationId: string | null;
  name: string;
  cwd: string;
  reason: InboxStopReason;
  at: number;
  resetsAt?: number;
}

/** The written background of a card. Nothing produces these yet. */
export interface InboxBackground {
  job?: string;
  why?: string;
  now?: string;
  holds?: string;
  takes?: string;
  undo?: string;
  leads?: Record<string, string>;
}

/** The ask a card answers. `payload` is the event's own (tool_name, tool_input, suggestions, denyListed…). */
interface InboxAsk {
  requestId: string;
  payload: Record<string, unknown>;
  /** Long strings were cut for the push: `inbox:list` with this item's id returns them whole. */
  truncated?: true;
}

export type InboxProvider = 'claude' | 'native' | 'antigravity';

export interface InboxItem {
  /** Stable for the life of the thing: a request id, or "<what>:<id>". Snooze is keyed by it. */
  id: string;
  kind: InboxKind;
  /** null: a saved question whose chat is not open. */
  sessionId: string | null;
  conversationId: string | null;
  name: string;
  cwd: string;
  provider: InboxProvider;
  /** One line: the question itself, or what the chat wants. Empty on a working row. */
  title: string;
  /** Working rows: the running tool's name, if one is running. */
  tool?: string;
  waitingSince: number;
  snoozedUntil?: number;
  /** Asked before the app restarted: a question is answered by reopening the chat; anything else only opens it. */
  saved?: true;
  /** Saved items only: what reopening the conversation needs. */
  projectSlug?: string;
  binding?: { providerId: string; modelId: string };
  /** An amber chat: it may or may not be waiting. */
  mayNeedYou?: true;
  ask?: InboxAsk;
  stop?: InboxStop;
  background?: InboxBackground;
}

/** 'closed': it ended without anyone answering. */
export type InboxClosedAs = 'answered' | 'closed';

export interface InboxSnapshot {
  items: InboxItem[];
  /** The Inbox button shows its dot. */
  dot: boolean;
  /** Request ids that ended in the last ten minutes, so a late press can say which. */
  closed: Record<string, InboxClosedAs>;
}

export interface InboxChannelTypes {
  'inbox:list': { request: { itemId?: string } | undefined; response: InboxSnapshot };
  'inbox:snooze': { request: { itemId: string; until: number }; response: boolean };
  'inbox:unsnooze': { request: { itemId: string }; response: boolean };
}

export interface InboxBridge {
  list: (itemId?: string) => Promise<InboxSnapshot>;
  snooze: (itemId: string, until: number) => Promise<boolean>;
  unsnooze: (itemId: string) => Promise<boolean>;
  onChanged: (cb: (snapshot: InboxSnapshot) => void) => () => void;
}
