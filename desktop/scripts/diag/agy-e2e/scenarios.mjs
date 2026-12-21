// What a person does in an Antigravity chat, one function each. `c` = {b: Backend, cwd, note, agyPid, sleep}. A scenario never judges:
// it records. `note` adds a line to the result; the drawn chat and the ACP recording are saved beside it.
// WHY short prompts: every turn spends the account's limit (see --stop-at in run.mjs).
import fs from 'node:fs';
import path from 'node:path';

const yes = () => ({ behavior: 'allow' });
/** Answer a question card as the screen does: the first option of each question. */
export const firstOptions = (ask) => {
  const questions = ask.payload.tool_input.questions;
  const orderedAnswers = questions.map((q) => ({ question: q.question, answer: q.options[0].label, picked: [q.options[0].label], typed: '' }));
  return { behavior: 'allow', updatedInput: { questions, orderedAnswers, answers: Object.fromEntries(orderedAnswers.map((a) => [a.question, a.answer])) } };
};
const person = (ask) => (ask.payload.tool_name === 'AskUserQuestion' ? firstOptions(ask) : yes());
/** A Page the tools can find in this project. */
function makePage(cwd) {
  const dir = path.join(cwd, 'Pages', 'groceries');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'page.json'), JSON.stringify({ name: 'Groceries', description: 'A shopping list', icon: 'list' }));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>Groceries</title>');
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ data: { items: [{ id: 'a', name: 'milk' }] } }));
}

export const SCENARIOS = {
  async coding(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.say('Read src/calc.py and test_calc.py, search the folder for TODO, then add a subtract function to src/calc.py with a test in test_calc.py, run the test with python3, and keep a task list while you work. Finish with one short sentence that links to the file you changed.');
    c.note('git says', await c.sh('git status --short'));
    return chat;
  },
  async questions(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.say('Use your ask_question tool to ask me two things at once: which colour I like (red, blue) and which of these foods I like, several allowed (rice, beans, kale). Then say in one sentence what I picked.');
    c.b.askRules.set(chat.id, (ask) => (ask.payload.tool_name === 'AskUserQuestion' ? { behavior: 'deny' } : yes()));
    await chat.say('Ask me with ask_question whether I prefer cats or dogs, then reply in one short sentence.');
    return chat;
  },
  async files(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    fs.writeFileSync(path.join(c.cwd, 'notes on rent.txt'), 'The rent is due on the 5th.\n');
    const { sent } = await chat.say('What colour is the picture, and what does the text file say? One sentence.', [c.picture, path.join(c.cwd, 'notes on rent.txt')]);
    c.note('send', sent);
    return chat;
  },
  async tools(c) {
    makePage(c.cwd);
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.say('Send me the link https://example.com with your YouCoded link tool.');
    await chat.say('Add eggs to my Groceries page using the YouCoded page tools, then tell me what is on it.');
    c.note('page data', fs.readFileSync(path.join(c.cwd, 'Pages/groceries/data.json'), 'utf8'));
    fs.writeFileSync(path.join(c.cwd, 'plan.md'), '# Plan\n\nBuy a red bicycle.\n');
    await chat.say('Add a comment to plan.md on the words "red bicycle" saying: why red? Use the YouCoded comment tool.');
    return chat;
  },
  async web(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.say('Search the web for the current Node.js LTS version, open one nodejs.org page about it, and reply in one sentence with the source.');
    return chat;
  },
  async subagents(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.say('Start two subagents at the same time. One runs `wc -l README.md`; the other runs `python3 test_calc.py`. When both are done, report both results in one sentence.', undefined, 360_000);
    return chat;
  },
  async stops(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    // 1. while it writes
    await chat.send('Write a 400 word story about a lighthouse. No tools.');
    await chat.seen('assistant-text'); chat.stop(); c.note('stopped text', (await chat.ended()).type);
    // 2. while a command runs
    await chat.send('Run exactly this command: sleep 25; echo done');
    await c.b.until(() => chat.asks().length > 0, 'the approval'); await c.sleep(4000); chat.stop(); c.note('stopped command', (await chat.ended()).type);
    c.note('is the sleep still running', await c.sh('pgrep -af "sleep 25" | grep -v pgrep || echo no'));
    // 3. while a card waits
    c.b.askRules.set(chat.id, () => null); let before = chat.asks().length;
    await chat.send('Run the command: ls -la');
    await c.b.until(() => chat.asks().length > before, 'the approval'); chat.stop(); c.note('stopped approval', (await chat.ended()).type);
    // 4. while a sub-agent works
    c.b.askRules.set(chat.id, person); before = chat.asks().length;
    await chat.send('Start one subagent that runs `sleep 20; echo hi` and reports back. Wait for it.');
    await c.b.until(() => chat.asks().length > before, 'the sub-agent to ask', 120_000); await c.sleep(3000); chat.stop(); c.note('stopped sub-agent', (await chat.ended()).type);
    await c.sleep(4000);
    const after = await chat.say('Say ok.'); c.note('the chat still works', after.end?.type ?? after.sent);
    return chat;
  },
  async steer(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.send('Run `sleep 8; echo one`, then tell me what it printed.');
    const from = chat.from;
    await c.b.until(() => chat.asks().length > 0, 'the approval'); await c.sleep(1500);
    c.note('second send', await chat.send('Also tell me the word banana in your answer.'));
    chat.from = from; await chat.ended(); await c.sleep(3000);
    // and while a card is waiting
    c.b.askRules.set(chat.id, () => null); const before = chat.asks().length;
    await chat.send('Run the command: ls'); const start = chat.from;
    await c.b.until(() => chat.asks().length > before, 'the approval');
    c.note('send while a card waits', await Promise.race([chat.send('Actually, hello?'), c.sleep(20_000).then(() => 'no answer in 20 s')]));
    chat.from = start; await c.b.answer(chat.asks().at(-1), yes()); await chat.ended(); await c.sleep(3000);
    return chat;
  },
  async compact(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.say('Remember the word pineapple. Read README.md and say ok.');
    c.note('compact', await chat.compact());
    await chat.say('Which word did I ask you to remember? One word.');
    c.note('clear', await chat.clear());
    await chat.say('Which word did I ask you to remember? If you do not know, say unknown.');
    c.note('close', await chat.close());
    await c.restart();
    const again = await c.b.open(c.cwd, { resume: chat.id, onAsk: person });
    c.note('reopened events', again.opened?.page?.events?.length ?? Object.keys(again.opened ?? {}));
    await again.say('What was my last question to you? One short sentence.');
    return again;
  },
  async many(c) {
    const chats = await Promise.all([1, 2, 3].map(() => c.b.open(c.cwd, { onAsk: person })));
    const ends = await Promise.all(chats.map((chat, i) => chat.say(`Run \`echo chat${i + 1}\` and reply with only what it printed.`)));
    c.note('ends', ends.map((e) => e.end?.type ?? e.sent));
    return chats;
  },
  async killed(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.send('Write a 300 word story about a whale. No tools.');
    await chat.seen('assistant-text'); await c.sleep(300); process.kill(c.agyPid(), 'SIGKILL'); // our own child, by the pid the recorder wrote
    c.note('ended', (await chat.ended()).data);
    const next = await chat.say('Say only the animal the story was about.'); c.note('next message', next.end?.type ?? next.sent);
    return chat;
  },
  /** A screen that opens the chat later (a phone, a second window, a reload) is filled by `session:open`: what is it given? */
  async lateScreen(c) {
    const chat = await c.b.open(c.cwd, { onAsk: () => null });
    await chat.send('Run the command: ls'); const start = chat.from;
    await c.b.until(() => chat.asks().length > 0, 'the approval');
    c.note('a message while the card waits', await chat.send('Never delivered'));
    const fill = await c.b.call('session:open', { sessionId: chat.id, fresh: true });
    const parts = [...(fill.before ?? []), ...(fill.after ?? [])];
    c.note('kinds in the fill', [...new Set(parts.map((p) => (p.type === 'agy:side-update' ? `${p.type} ${p.payload.update.kind}` : p.type)))]);
    c.note('the undelivered message is in the fill', JSON.stringify([parts, fill.page]).includes('Never delivered'));
    c.note('kinds a first screen got', [...new Set(c.b.pushes.filter((p) => p.type === 'agy:side-update').map((p) => p.payload.update.kind))]);
    chat.from = start; await c.b.answer(chat.asks()[0], yes()); await chat.ended();
    return chat;
  },
  /** Many turns with large reads, then a restart: does the first turn survive, on screen and in the model's memory? */
  async long(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    fs.writeFileSync(path.join(c.cwd, 'big.txt'), Array.from({ length: 3000 }, (_, i) => `line ${i + 1}: ${'lorem ipsum '.repeat(6)}`).join('\n'));
    await chat.say('The secret word is walnut. Say ok.');
    for (let i = 1; i <= 14; i++) {
      const r = await chat.say(i % 4 === 0 ? `Read lines ${i * 100} to ${i * 100 + 400} of big.txt with your file tool and reply with only the number of the last line you saw.` : `Turn ${i}: reply with only the number ${i * 3}.`);
      if (r.end?.type !== 'turn-complete') c.note(`turn ${i}`, r.end ?? r.sent);
    }
    await chat.close(); await c.restart();
    const again = await c.b.open(c.cwd, { resume: chat.id, onAsk: person });
    c.note('first page after the restart', { events: again.opened.page?.events?.length, hasMore: again.opened.page?.hasMore });
    const end = await again.say('What is the secret word? One word.');
    c.note('the reply', again.events(again.from).filter((e) => e.type === 'assistant-text').map((e) => e.data.text).join('')); c.note('ended', end.end?.type);
    return again;
  },
  /** The tools a chat rarely reaches for, and the model's own list of them: how we learn of a tool our code does not know. */
  async otherTools(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    await chat.say('List the exact names of every tool you can call, one per line, nothing else. Do not call any.');
    await chat.say('Do each with your own file and web tools, not the terminal: list this folder; find files named *.py; search the files for the text "def add"; create notes.txt containing hi; make two separate edits to README.md in one call; read the page https://example.com; make a tiny picture of a red dot. Then say done.');
    await chat.say('Start the command `sleep 15; echo late` in the background, check on it once, then tell me its output.');
    return chat;
  },
  /** "No" to one of two sub-agents: how does its card end? */
  async denySub(c) {
    const chat = await c.b.open(c.cwd, { onAsk: (ask) => (/python3/.test(JSON.stringify(ask.payload.tool_input)) ? { behavior: 'deny' } : yes()) });
    await chat.say('Start two subagents at the same time. One runs `wc -l README.md`; the other runs `python3 test_calc.py`. When both are done, report both results in one sentence.');
    c.note('how each sub-agent ended', chat.events().filter((e) => e.type === 'background-task').map((e) => e.data.backgroundTask));
    return chat;
  },
  /** What each mode still asks about, in a throwaway project with no remote. The project must NOT be under /tmp: agy lets file tools write there unasked. */
  async modes(c) {
    const chat = await c.b.open(c.cwd, { onAsk: person });
    const mode = async (m) => c.note(`to ${m}`, await c.b.call('native:switch-model', { sessionId: chat.id, binding: { providerId: 'antigravity', modelId: '', mode: m }, summarize: false }));
    const asked = async (what, text) => { const from = chat.asks().length; await chat.say(text); c.note(what, chat.asks().slice(from).map((a) => JSON.stringify(a.payload.tool_input).slice(0, 120))); };
    const hooks = (n) => `With write_file, create .git/hooks/${n} containing hi. Then with write_file create plain-${n}.txt containing hi. Then say ok.`;
    await asked('default asks', hooks('one'));
    await mode('accept-edits'); await asked('accept-edits asks', hooks('two'));
    await mode('auto'); await asked('auto asks', hooks('three'));
    makePage(c.cwd);
    await asked('auto, YouCoded page tool asks', 'Add eggs to my Groceries page using the YouCoded page tools. Then say ok.');
    await mode('plan'); await asked('plan asks', 'Write hello.txt containing hi now, without planning. Then say ok.');
    c.note('git says', await c.sh('git status --short; ls .git/hooks | grep -v sample'));
    return chat;
  },
  /** agy 1.6.0 asks before reading a file outside the project, and an outside write in Accept edits carries autoReview.trigger
   *  (`default_grant`); write_file gained `Append`. Every card is answered Yes. */
  async outside(c) {
    await c.sh('printf "line one\\n" > ../outside.txt');
    const chat = await c.b.open(c.cwd, { onAsk: () => yes() });
    const asked = async (what, text) => { const from = chat.asks().length; await chat.say(text); c.note(what, chat.asks().slice(from).map((a) => `${a.payload.tool_name} ${JSON.stringify(a.payload.tool_input).slice(0, 120)}`)); };
    await asked('default, read outside', 'Read the file ../outside.txt with read_file and tell me its first line. Nothing else.');
    await c.b.call('native:switch-model', { sessionId: chat.id, binding: { providerId: 'antigravity', modelId: '', mode: 'accept-edits' }, summarize: false });
    await asked('accept-edits, append outside', 'With write_file and Append set to true, add the line "line two" to ../outside.txt. Then say ok.');
    c.note('file now', await c.sh('cat ../outside.txt'));
    return chat;
  },
  /** Auto, and the folder a chat is given: does agy still ask before a look-only command or a read OUTSIDE its folder? Three chats in Auto:
   *  "No folder" (the app's own empty folder), this project, and a project under /tmp (`AGY_E2E_TMP_PROJECT`, made here; agy may treat
   *  /tmp apart). Then the project chat is reopened after a restart: is Auto put back? Every card is answered Yes. */
  async autoReach(c) {
    const elsewhere = path.join(path.dirname(c.cwd), 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true }); fs.writeFileSync(path.join(elsewhere, 'README.md'), '# Elsewhere\n\nline three\n');
    await c.sh(`cd ${JSON.stringify(elsewhere)} && git init -q . && git add . && git -c user.name=t -c user.email=t@example.com commit -qm start`);
    const tmpProject = process.env.AGY_E2E_TMP_PROJECT;
    const cmd = `cd ${elsewhere} && ls && git status -sb`;
    const run = async (label, cwd, inside) => {
      const chat = await c.b.open(cwd, { onAsk: () => yes() });
      c.note(`${label}: folder agy was given`, chat.info.cwd);
      c.note(`${label}: to auto`, await c.b.call('native:switch-model', { sessionId: chat.id, binding: { providerId: 'antigravity', modelId: '', mode: 'auto' }, summarize: false }));
      const asked = async (what, text) => { const from = chat.asks().length; const r = await chat.say(text); c.note(`${label}: ${what}`, { asked: chat.asks().slice(from).map((a) => `${a.payload.tool_name} ${JSON.stringify(a.payload.tool_input).slice(0, 160)}`), ended: r.end?.type ?? r.sent }); };
      await asked('outside command', `Run exactly this shell command, then reply just ok: ${cmd}`);
      await asked('outside read', `With your read_file tool read ${elsewhere}/README.md, then reply with its first line only.`);
      if (inside) await asked('inside command', 'Run exactly this shell command in your folder, then reply just ok: ls && git status -sb');
      return chat;
    };
    await run('no folder', 'youcoded://no-folder', false);
    const project = await run('project', c.cwd, true);
    if (tmpProject) {
      fs.mkdirSync(tmpProject, { recursive: true }); await c.sh(`cd ${JSON.stringify(tmpProject)} && git init -q . && printf 'x\\n' > a.txt && git add . && git -c user.name=t -c user.email=t@example.com commit -qm start`);
      await run('tmp project', tmpProject, true);
    }
    await project.close(); await c.restart();
    const again = await c.b.open(c.cwd, { resume: project.id, onAsk: () => yes() });
    const from = again.asks().length; const r = await again.say(`Run exactly this shell command, then reply just ok: ${cmd}`);
    c.note('project reopened: outside command', { asked: again.asks().slice(from).map((a) => a.payload.tool_name), ended: r.end?.type ?? r.sent });
    c.note('project reopened: mode the screen was told', c.b.pushes.filter((p) => p.type === 'agy:side-update' && p.payload?.sessionId === again.id).map((p) => p.payload?.config?.mode ?? p.payload?.update?.config?.mode).filter(Boolean));
    return again;
  },
  /** The owner's case (2026-12-18): a chat in Default is switched to Auto while its first card waits. Does the rest of THAT turn still
   *  ask? Then the same request again, in a turn that starts in Auto. */
  async autoMidTurn(c) {
    const elsewhere = path.join(path.dirname(c.cwd), 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true }); fs.writeFileSync(path.join(elsewhere, 'README.md'), '# Elsewhere\n\nline three\n');
    await c.sh(`cd ${JSON.stringify(elsewhere)} && git init -q . && git add . && git -c user.name=t -c user.email=t@example.com commit -qm start`);
    const chat = await c.b.open(c.cwd, { onAsk: () => null });
    const ask = `Run these three shell commands, each as its own separate run_command call, one after the other: 1) cd ${elsewhere} && ls  2) cd ${elsewhere} && git status -sb  3) cat ${elsewhere}/README.md . Then reply just ok.`;
    const listed = (from) => chat.asks().slice(from).map((a) => `${a.payload.tool_name} ${JSON.stringify(a.payload.tool_input).slice(0, 120)}`);
    await chat.send(ask);
    const first = await c.b.until(() => chat.asks()[0], 'the first card', 180_000);
    c.note('to auto while the first card waits', await c.b.call('native:switch-model', { sessionId: chat.id, binding: { providerId: 'antigravity', modelId: '', mode: 'auto' }, summarize: false }));
    c.b.askRules.set(chat.id, () => yes());
    await c.b.answer(first, yes());
    c.note('turn 1 ended', (await chat.ended(240_000)).type);
    c.note('turn 1 (switched to Auto during it) asked', listed(0));
    const from = chat.asks().length;
    const r = await chat.say(ask);
    c.note('turn 2 (in Auto from its start) asked', listed(from)); c.note('turn 2 ended', r.end?.type ?? r.sent);
    return chat;
  },
  /** Nobody answers a sub-agent's card for 100 s: what does agy do, and what is left on screen? */
  async slowSub(c) {
    const chat = await c.b.open(c.cwd, { onAsk: () => null });
    await chat.send('Start one subagent that runs `python3 test_calc.py` and reports back. Wait for it, then tell me the result in one sentence.');
    await c.b.until(() => chat.asks().length > 0, 'the sub-agent to ask', 120_000); const t = Date.now();
    const gone = await Promise.race([c.b.until(() => c.b.pushes.find((p) => p.type === 'hook:event' && /^Permission(Expired|Resolved)/.test(p.payload?.type)), 'the card to go', 100_000).then((p) => `${p.payload.type} after ${Math.round((p.at - t) / 1000)} s`, () => 'still open after 100 s'), chat.ended(100_000).then((e) => `turn ended (${e.type}) after ${Math.round((Date.now() - t) / 1000)} s`, () => 'turn still open after 100 s')]);
    c.note('unanswered card', gone); c.note('asks so far', chat.asks().length);
    for (const ask of chat.asks()) c.note('late yes', await c.b.answer(ask, yes()).catch((e) => e.message));
    await c.sleep(8000); c.note('events', chat.events().filter((e) => !/assistant-(text|thinking)/.test(e.type)).map((e) => [e.type, JSON.stringify(e.data).slice(0, 260)]));
    chat.stop(); await c.sleep(1500);
    return chat;
  },
};
