// The Inbox drawings' shared bits (see InboxView.tsx): the card's kind mark, a group heading, the tools row.
import React, { useState } from 'react';
import { Button, Select } from '../ui';
import type { InboxKind, WORKING } from './inbox-drawing';

const PATHS: Record<InboxKind, string> = {
  question: 'M9.2 9a2.8 2.8 0 1 1 4 2.6c-.8.4-1.2 1-1.2 1.9M12 17h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  permission: 'M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6l7-3zM12 9v4M12 16h.01',
  stopped: 'M10 9v6M14 9v6M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
  finished: 'M8.5 12.2l2.4 2.4 4.8-5M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
};
export function Glyph({ kind }: { kind: InboxKind }) {
  return (
    <span aria-hidden="true" className="shrink-0 w-9 h-9 rounded-md bg-inset border border-edge-dim flex items-center justify-center text-fg-2">
      <svg className="w-5 h-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round"><path d={PATHS[kind]} /></svg>
    </span>
  );
}
export const Heading = ({ children, count }: { children: React.ReactNode; count?: number }) => (
  <h3 className="text-base font-medium text-fg px-1">{children}{count != null && <span className="ml-2 text-sm font-normal text-fg-muted">{count}</span>}</h3>
);

/** The first group's heading with the page's tools at its right. WHY no "Inbox" title: the window's top strip already says it. */
export function Bar({ count }: { count: number }) {
  const [project, setProject] = useState('all');
  return (
    <div className="flex items-center gap-2">
      <Heading count={count}>Needs you</Heading>
      <div className="flex-1" />
      <Select size="sm" className="w-36" aria-label="Project" value={project} onChange={setProject}
        options={[{ value: 'all', label: 'All projects' }, { value: 'garden', label: 'Garden planner' }, { value: 'photo', label: 'Photo sorter' }]} />
      <Button variant="secondary" size="sm">Notes</Button>
    </div>
  );
}

export function Working({ rows }: { rows: typeof WORKING }) {
  return (
    <section className="flex flex-col gap-3">
      <Heading count={rows.length}>Working</Heading>
      <div className="bg-panel border border-edge rounded-lg px-4 py-1 card-raised">
        {rows.map((w) => (
          <div key={w.chat} className="flex items-center gap-3 py-2.5 text-sm min-w-0">
            <span className="w-2 h-2 rounded-full bg-green-400 shrink-0" aria-hidden="true" />
            <span className="text-fg truncate">{w.chat}</span>
            <span className="flex-1 min-w-0 text-xs text-fg-muted truncate text-right">{w.doing}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
