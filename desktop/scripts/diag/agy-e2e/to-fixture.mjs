// node scripts/diag/agy-e2e/to-fixture.mjs <recording.jsonl> <project folder> <private home> > tests/fixtures/agy/<name>.jsonl
// Turns a recording made by record.mjs into a fixture: the folders, the user's name and the per-run tool folders are replaced, nothing
// else. WHY only replacing: a fixture must stay what Antigravity really sent, in order, or a test proves nothing about it.
import fs from 'node:fs';
import os from 'node:os';

const [file, project, home] = process.argv.slice(2);
if (!file || !project || !home) { console.error('usage: to-fixture.mjs <recording.jsonl> <project folder> <private home>'); process.exit(1); }
const swaps = [[project, '/home/user/agy/work'], [home, '/home/user'], [os.homedir(), '/home/user'], [os.hostname(), 'computer']];
const clean = (t) => swaps.reduce((out, [from, to]) => out.replaceAll(from, to), t)
  .replace(/\/run\/user\/\d+\/youcoded-tools-[0-9a-f]+\/[0-9a-f-]+/g, '/home/user/agy/tools').replace(new RegExp(`\\b${os.userInfo().username}\\b`, 'g'), 'user');

const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
// WHY joined first: a reply arrives in pieces and a folder can be cut across two of them. The replacement goes where the folder began;
// the rest of it is taken out of the pieces after. Every piece stays in its place.
const streams = new Map();
for (const { msg } of lines) {
  const u = msg?.params?.update;
  if (/_chunk$/.test(u?.sessionUpdate ?? '') && typeof u.content?.text === 'string') { const key = `${u.sessionUpdate} ${u.messageId ?? ''}`; streams.set(key, [...(streams.get(key) ?? []), u.content]); }
}
for (const pieces of streams.values()) for (const [from, to] of swaps) {
  for (;;) {
    const at = pieces.map((p) => p.text).join('').indexOf(from); if (at < 0) break;
    let start = 0, left = from.length, put = to;
    for (const p of pieces) {
      const end = start + p.text.length;
      if (end > at && left > 0) { const i = Math.max(0, at - start); const n = Math.min(left, p.text.length - i); start = end; p.text = p.text.slice(0, i) + put + p.text.slice(i + n); put = ''; left -= n; } else start = end;
    }
  }
}
const text = lines.map((l) => clean(JSON.stringify(l))).join('\n') + '\n';
// A leak check, not a filter: better no fixture than one that names a person or carries a key.
const leak = /[\w.+-]+@[\w-]+\.[a-z]{2,}|ya29\.|AIza[\w-]{20}|gh[pousr]_\w{20}|\/tmp\/claude-/i.exec(text);
if (leak) { console.error(`not written: it still holds "${leak[0].slice(0, 12)}…"`); process.exit(1); }
process.stdout.write(text);
