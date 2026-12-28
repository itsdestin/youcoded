// What Windows reports when a recursively watched folder is deleted, and whether the path can be used again. Plain node, no app code.
const fs = require('fs'), os = require('os'), path = require('path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function run(label, withFiles) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ycprobe-'));
  const root = path.join(base, 'proj'); fs.mkdirSync(root);
  if (withFiles) { fs.mkdirSync(path.join(root, 'sub')); fs.writeFileSync(path.join(root, 'a.txt'), 'x'); fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'y'); }
  let n = 0, errs = []; const first = [];
  const w = fs.watch(root, { recursive: true }, (t, name) => { n++; if (first.length < 8) first.push(`${t}:${name}`); });
  w.on('error', (e) => errs.push(e.code || e.message));
  await sleep(600);
  n = 0;
  let rm = 'ok'; try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch (e) { rm = e.code; }
  await sleep(1000); const at1 = n; await sleep(3000); const at4 = n;
  const exists = fs.existsSync(root);
  let again = 'ok'; try { fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'a.txt'), 'z'); } catch (e) { again = e.code; }
  await sleep(1000);
  console.log(JSON.stringify({ label, rm, eventsAfter1s: at1, eventsAfter4s: at4, errors: errs.slice(0, 5), errorCount: errs.length, first, existsAfter: exists, recreate: again, eventsAfterRecreate: n - at4 }));
  w.close(); try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
}
(async () => { console.log(process.platform, process.version); await run('empty', false); await run('with files', true); process.exit(0); })();
