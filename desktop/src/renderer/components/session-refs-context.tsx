import React from 'react';

/**
 * Whether a `conversations` fence becomes a live reference block. Off by default,
 * on only for the live assistant bubble: a previewed past conversation's ids may
 * come from another device. Its own module because tests mock MarkdownContent, and
 * a partial mock drops unlisted exports.
 */
export const SessionRefsEnabled = React.createContext(false);
