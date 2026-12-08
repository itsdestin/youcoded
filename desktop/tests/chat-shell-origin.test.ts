// Every component that shows a chat's content must open and reveal files through chat-shell.ts, which carries the originating chat to main
// (main refuses only a watched chat's paths). Calling the raw bridge there would send no origin, so a watched chat's path would open THIS device's file of that name.
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '../src/renderer/components');
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
// Chat content: the chat view, tool cards, deliverables, the files panel and its viewers, and the right-click menus on chat content.
// NOT chat content, so free to call the bridge with no origin: project-view/, office/, Settings, specialists.
const chatContent = (f: string) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f)
  && !/[\\/](project-view|office)[\\/]/.test(f) && !/SpecialistsSection/.test(f);
const RAW = /\.(openPath|showItemInFolder)\??\.?\(/;

describe('chat content opens files through chat-shell', () => {
  it('no chat-content component calls shell.openPath / showItemInFolder directly', () => {
    const offenders = walk(root).filter(chatContent).filter((f) => RAW.test(fs.readFileSync(f, 'utf8')));
    expect(offenders.map((f) => path.relative(root, f))).toEqual([]);
  });
});
