// How many times the computer has SAID pages may have changed (its push, or a reconnect). PageHost takes the count
// before reading a page, to know afterwards whether that read can be behind. Its own module: tests replace use-pages.
let notices = 0;

export const notePageChange = (): void => { notices++; };
export const pageChangeNotices = (): number => notices;
