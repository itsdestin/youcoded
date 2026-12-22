// Removing a synced project stops syncing but never deletes its GitHub backup;
// this note says so, with a link. One component so both places word it alike.
import React from 'react';
import { Button, Callout } from './ui';

export function GithubBackupNote({ url }: { url: string | null }) {
  return (
    <Callout
      tone="info"
      title="Your GitHub backup stays"
      actions={url ? (
        <Button variant="secondary" size="sm" onClick={() => void window.claude.shell.openExternal(url)}>
          Open on GitHub
        </Button>
      ) : undefined}
    >
      YouCoded never deletes it. To delete it yourself, open it on GitHub, go to Settings, and
      choose Delete this repository at the bottom of the page.
    </Callout>
  );
}
