// The Inbox's own wording of times, projects and what a chat is doing.
import { useEffect, useState } from 'react';

export function ageWords(since: number, now: number = Date.now()): string {
  const minutes = Math.max(1, Math.floor((now - since) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return days < 14 ? `${days}d` : `${Math.floor(days / 7)}w`;
}

/** Time away, in words. */
export function awayWords(ms: number): string {
  const days = Math.floor(ms / 86_400_000);
  if (days < 14) return `${days} days`;
  return days < 60 ? `${Math.floor(days / 7)} weeks` : `${Math.floor(days / 30)} months`;
}

export function backAtWords(until: number, now: number = Date.now()): string {
  const time = new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return new Date(until).toDateString() === new Date(now).toDateString() ? `Back at ${time}` : `Back tomorrow at ${time}`;
}

/** A running tool in plain words; a tool with no words of its own says nothing. */
export function doingWords(tool: string | undefined): string {
  switch (tool) {
    case 'Bash': case 'PowerShell': return 'Running a command';
    case 'Read': return 'Reading a file';
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit': return 'Changing a file';
    case 'Grep': case 'Glob': return 'Searching your files';
    case 'WebSearch': return 'Searching the web';
    case 'WebFetch': return 'Reading a web page';
    case 'Task': case 'Agent': return 'Working with a specialist';
    default: return '';
  }
}

const trim = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** A project's name: the one the person gave its folder, else the folder's own. */
export function useProjectName(): (cwd: string) => string {
  const [named, setNamed] = useState<ReadonlyMap<string, string>>(() => new Map());
  useEffect(() => {
    let gone = false;
    (window.claude as { folders?: { list?: () => Promise<unknown> } } | undefined)?.folders?.list?.().then((list) => {
      if (gone || !Array.isArray(list)) return;
      setNamed(new Map((list as Array<{ path: string; nickname?: string }>).filter((f) => f.nickname).map((f) => [trim(f.path), f.nickname!])));
    }, () => {}); // benign: the folder's own name is shown
    return () => { gone = true; };
  }, []);
  return (cwd) => named.get(trim(cwd)) ?? trim(cwd).split('/').pop() ?? cwd;
}
