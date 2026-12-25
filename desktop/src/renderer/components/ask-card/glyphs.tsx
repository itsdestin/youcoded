// The line drawings that say what kind of thing a card or a step is about.
const PATHS = {
  terminal: 'M4 6h16v12H4zM7.5 10l2.5 2-2.5 2M12.5 14.5h4',
  file: 'M7 3.5h6.5L18 8v12.5H7zM13.5 3.5V8H18',
  pencil: 'M4.5 19.5l1-4L16 5l3 3L8.5 18.5zM14 7l3 3',
  search: 'M10.5 17a6.5 6.5 0 100-13 6.5 6.5 0 000 13zM15.5 15.5L20 20',
  globe: 'M12 20.5a8.5 8.5 0 100-17 8.5 8.5 0 000 17zM3.5 12h17M12 3.5c2.4 2.3 3.6 5.1 3.6 8.5s-1.2 6.2-3.6 8.5c-2.4-2.3-3.6-5.1-3.6-8.5s1.2-6.2 3.6-8.5z',
  question: 'M12 20.5a8.5 8.5 0 100-17 8.5 8.5 0 000 17zM9.7 9.6a2.4 2.4 0 114 1.9c-.9.7-1.7 1.2-1.7 2.3M12 16.4v.1',
  folder: 'M3.5 6.5h6l2 2h9v10h-17z',
  palette: 'M12 3.5a8.5 8.5 0 100 17c1.4 0 1.8-1 1.4-2-.5-1.3.3-2.5 1.8-2.5h2.3a3 3 0 003-3c0-5.2-3.8-9.5-8.5-9.5zM8 11v.1M11 7.8v.1M15 8.6v.1',
  person: 'M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20c.8-3.6 3.8-5.5 7.5-5.5s6.7 1.9 7.5 5.5',
  thought: 'M9.5 19.5h5M10.5 16.5h3M9 14.5a5.5 5.5 0 116 0v2H9z',
  list: 'M9 7h10M9 12h10M9 17h10M5 7v.1M5 12v.1M5 17v.1',
  stopped: 'M12 20.5a8.5 8.5 0 100-17 8.5 8.5 0 000 17zM10 9.2v5.6M14 9.2v5.6',
  finished: 'M12 20.5a8.5 8.5 0 100-17 8.5 8.5 0 000 17zM8.4 12.3l2.5 2.5 4.8-5.2',
  clock: 'M12 20.5a8.5 8.5 0 100-17 8.5 8.5 0 000 17zM12 7.5V12l3 2',
  open: 'M11 5H6.5A1.5 1.5 0 005 6.5v11A1.5 1.5 0 006.5 19h11a1.5 1.5 0 001.5-1.5V13M14.5 4.5h5v5M19.2 4.8L11.5 12.5',
  back: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 010 11H11',
  down: 'M6 9.5l6 6 6-6',
  up: 'M6 14.5l6-6 6 6',
  flag: 'M6 20.5v-16h12l-2.8 4.2L18 13H6',
  archive: 'M4 5h16v4H4zM5.5 9v10.5h13V9M10 13h4',
  plug: 'M9 3.5v4M15 3.5v4M6.5 7.5h11v3.5a5.5 5.5 0 01-11 0zM12 16.5v4',
} as const;
export type Glyph = keyof typeof PATHS;

export function KindIcon({ name, className }: { name: Glyph; className: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className}`} aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

/** The warning triangle, drawn like the app's status icons: a thin outline round a heavier mark. */
export function WarnIcon({ className }: { className: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinejoin="round" className={`shrink-0 ${className}`} aria-hidden="true">
      <path d="M10.27 4.5L3 17.1A2 2 0 004.73 20h14.54A2 2 0 0021 17.1L13.73 4.5a2 2 0 00-3.46 0z" />
      <path d="M12 9.2v4.6" strokeWidth={2} strokeLinecap="round" />
      <circle cx="12" cy="17" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}
