import { createContext } from 'react';

/** Where a phone's file page takes the editor's controls: `head` beside Save, `bar` above the keyboard. Null elsewhere. */
export const PhoneEditSlots = createContext<{ head: HTMLElement | null; bar: HTMLElement | null } | null>(null);
