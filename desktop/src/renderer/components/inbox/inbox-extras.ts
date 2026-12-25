// What only the practice app draws on the Inbox: the parts of the approved design that are not built yet
// (dev/workbench/inbox/). The app registers nothing, so none of it ships.
import type { ComponentType } from 'react';
import type { SessionInfo } from '../../../shared/types';
import type { InboxItem } from '../../../shared/inbox-types';

/** The open chats, as the page host has them. */
export type InboxChats = ReadonlyArray<Pick<SessionInfo, 'id' | 'name'> & Partial<Pick<SessionInfo, 'provider' | 'cwd' | 'model' | 'providerType'>>>;
export interface ManagerProps { sessions?: InboxChats; onClose?: () => void }

export interface InboxExtras {
  /** The manager: a side of its own on a computer, over the list on a phone. */
  Side?: ComponentType<ManagerProps>;
  /** Above the list: the catch-up after days away. */
  Above?: ComponentType;
  /** A stopped card's words and its button. */
  stopWords?: (item: InboxItem) => { title: string; detail: string; status?: 'quiet'; action?: string; resumes?: string } | undefined;
}

let extras: InboxExtras = {};
export const setInboxExtras = (next: InboxExtras): void => { extras = next; };
export const inboxExtras = (): InboxExtras => extras;
