// WHY a module of its own: the switch-over sets this flag, and both the transcript mirror and the conversation service read it. A leaf with no imports cannot create a cycle and is not replaced by a test's fake of the mirror.
let off = false;
export const setOldChatSyncOff = (v: boolean): void => { off = v; };
export const isOldChatSyncOff = (): boolean => off;
