// What a page with an allowed `inbox` line is told. Only these five facts, and only a question keeps its own words.
import type { InboxItem } from '../../shared/inbox-types';
import type { PageInboxItem } from '../../shared/pages-types';
import { withoutSecrets } from './inbox-store';

/** A title made from nothing a chat asked to run or change: other kinds' own titles can name a command or a file. */
function titleFor(item: InboxItem): string {
  switch (item.kind) {
    case 'question': return item.title;
    case 'finished': return item.name;
    case 'permission': return 'Needs your permission';
    case 'plan': return 'Has a plan for you to approve';
    case 'stopped': return 'Stopped';
    default: return item.mayNeedYou ? 'May need you' : 'Needs you in the chat';
  }
}

/** Snoozed and working chats are not waiting for anyone. */
export function inboxForPage(items: InboxItem[], projectName: (cwd: string) => string): PageInboxItem[] {
  return items.filter((i) => i.kind !== 'working' && !i.snoozedUntil).map((i) => ({
    title: withoutSecrets(titleFor(i)),
    kind: i.kind as PageInboxItem['kind'],
    job: i.background?.job ?? null,
    project: projectName(i.cwd),
    waitingSince: new Date(i.waitingSince).toISOString(),
  }));
}
