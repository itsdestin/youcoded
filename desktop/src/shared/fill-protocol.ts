// The version of how a screen is filled, said in the page's `client:ready`. Version 2 = filled by `session:open`.
// Computers on 1.3.3+ read it and refuse a page that says an older one, so the page keeps saying it.
export const FILL_PROTOCOL_VERSION = 2;
