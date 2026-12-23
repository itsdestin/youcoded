import type { ReactNode } from 'react';

/** A permission ask that is not a tool call, drawn by ToolCard like every other ask. */
export interface ToolCardAsk {
  label: string;
  /** The site. */
  detail?: ReactNode;
  question: string;
  note?: ReactNode;
  answer: (decision: object) => Promise<unknown>;
  /** The person's own Chrome can never remember. */
  noAlways?: boolean;
  /** A buy or send must never be a stray key. */
  noKeyboard?: boolean;
  body?: ReactNode;
  /**
   * An ask that SPENDS money: the same frame as every ask, click-only. The chat-wide choice
   * answers `{ decision: { behavior: 'allow' }, allowForChat: true }`.
   */
  money?: { approve: string; decline: string; chat?: string; approveVariant?: 'primary'; approveDisabled?: boolean; lead?: ReactNode };
}
