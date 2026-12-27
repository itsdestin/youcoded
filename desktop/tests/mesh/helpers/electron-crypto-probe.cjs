// Runs INSIDE the Electron binary (ELECTRON_RUN_AS_NODE=1) and exercises the real mesh crypto and durable-file code, source files straight from src/main/mesh (TypeScript compiled on the fly).
// WHY: every other mesh test runs in plain Node. The app runs in Electron, whose crypto library lacks things Node has (ChaCha20-Poly1305 was the first one found, by the first real run).
// Prints one JSON line. Never prints a key or a secret: only hashes of results the parent can recompute.
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ts = require('typescript');
Module._extensions['.ts'] = (m, filename) => {
  m._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, filename);
};
const root = process.argv[2];
const mesh = (f) => require(path.join(root, 'src/main/mesh', f));
(async () => {
  const out = { electron: process.versions.electron || null, steps: {} };
  const step = async (name, fn) => { try { out.steps[name] = await fn(); } catch (e) { out.steps[name] = `FAILED: ${String((e && e.message) || e).slice(0, 120)}`; } };
  const hex = (b) => Buffer.from(b).toString('hex');
  const bytes = mesh('crypto/bytes.ts');
  const aead = mesh('crypto/aead.ts');
  const curves = mesh('crypto/curves.ts');
  const key = Buffer.alloc(32, 7), nonce = Buffer.alloc(12, 3), aad = Buffer.from('aad'), pt = Buffer.from('frame body');
  await step('aead', () => { const s = aead.aeadSeal(key, nonce, aad, pt); if (!aead.aeadOpen(key, nonce, aad, s).equals(pt)) throw new Error('round trip'); return hex(s); });
  await step('sha256', () => hex(bytes.sha256(Buffer.from('x'))));
  await step('sha512', () => hex(bytes.sha512(Buffer.from('x'))));
  await step('hkdf', () => hex(bytes.hkdfSha256(Buffer.alloc(32, 1), Buffer.alloc(32, 2), Buffer.from('i'), 42)));
  await step('ed25519', () => { const seed = Buffer.alloc(32, 9); const pub = curves.ed25519PublicFromSeed(seed); const sig = curves.ed25519Sign(seed, Buffer.from('m')); if (!curves.ed25519Verify(pub, Buffer.from('m'), sig)) throw new Error('verify'); return hex(pub) + ':' + hex(sig); });
  await step('x25519', () => { const a = Buffer.alloc(32, 5), b = Buffer.alloc(32, 6); return hex(curves.x25519Dh(a, curves.x25519PublicFromSecret(b))); });
  await step('hmac', () => hex(bytes.hmacSha256(Buffer.alloc(32, 4), Buffer.from('d'))));
  await step('random', () => require('crypto').randomBytes(16).length === 16 && require('crypto').randomInt(10) < 10);
  await step('durable-file', async () => {
    const fsd = mesh('fs-durable.ts'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-probe-')); try { const f = path.join(dir, 'a', 'b.bin'); await fsd.writeFileDurable(f, Buffer.from('hello')); await fsd.syncDir(path.dirname(f)); const back = await fsd.readFileIfExists(f); return back.toString() === 'hello'; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  await step('pairing-and-frame', () => {
    // a whole typed-code pairing in memory, then one sealed frame opened by the new device (the same calls the service makes)
    const P = mesh('crypto/pairing.ts'); const I = mesh('crypto/identity.ts'); const R = mesh('crypto/roster.ts'); const K = mesh('crypto/keys.ts'); const F = mesh('crypto/frames.ts');
    const id = I.generateIdentity(); const setId = I.setIdFor(id.signKey);
    const state = { setId, secrets: new Map([[1, K.newSetSecret()]]), roster: [R.makeGenesisEntry(id, 'Desktop', 'linux', 1)] };
    const prompts = [];
    const E = new P.Existing(id, state, { onAddPrompt: (info) => { prompts.push(info); return true; }, onAdded: () => {} });
    const inv = E.openInvite();
    const N = new P.NewDevice(I.generateIdentity(), { room: inv.room, secret: inv.secret }, { name: 'Phone', platform: 'android' });
    const q = [{ dir: 'N2E', bytes: N.start() }];
    for (let i = 0; q.length && i < 200; i++) { const it = q.shift(); if (it.dir === 'N2E') for (const r of E.onMessage('n1', it.bytes)) q.push({ dir: 'E2N', bytes: r }); else for (const r of [...N.onMessage(it.bytes), ...N.agree(true)]) q.push({ dir: 'N2E', bytes: r }); }
    if (!N.result || !N.result.ok) throw new Error('pairing did not finish: ' + JSON.stringify(N.result));
    const sender = new F.FrameSender({ identity: id, setId });
    const wire = sender.seal({ secret: state.secrets.get(1), gen: 1, group: 'chat:x', kind: 'lines', body: { ok: 1 } });
    const rx = new F.FrameReceiver({ setId: N.result.setId, secretFor: (g) => N.result.secrets.get(g), signKeyFor: (d) => N.result.devices.get(hex(d))?.signKey });
    if (rx.open(wire).body.ok !== 1) throw new Error('frame body');
    return N.result.sas === prompts[0].sas && /^\d{6}$/.test(N.result.sas);
  });
  console.log('PROBE ' + JSON.stringify(out));
})().catch((e) => { console.log('PROBE ' + JSON.stringify({ fatal: String((e && e.message) || e).slice(0, 200) })); process.exit(0); });
