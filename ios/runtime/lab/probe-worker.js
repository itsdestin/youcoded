// lab/probe-worker.js — the measurements themselves (see probe.html). One stage per page load, because the stages
// that fill memory are EXPECTED to end with iOS closing the page's process; the app then starts the next stage.
//   0: which engine features exist, how fast plain code runs, how well it takes thousands of small compiled modules
//   1: how much ordinary WebAssembly memory can really be used     2: the same for memory shared between threads
//   3: the same for 64-bit WebAssembly memory (above 4 GB)
const stage = Number(new URLSearchParams(self.location.search).get('stage') || 0);
const say = (o) => self.postMessage(o);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// --- A tiny WebAssembly writer: enough to build one function, so no build step and no bundled binary is needed.
const uleb = (n) => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return out; };
const sleb = (n) => { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { out.push(b); return out; } out.push(b | 0x80); } };
const section = (id, body) => [id, ...uleb(body.length), ...body];
/** A module exporting run(n): n rounds of a xorshift step, seeded with `seed` so every module's code differs. */
function xorshiftModule(seed) {
  const code = [
    0x01, 0x01, 0x7f,                    // one local: x (i32)
    0x41, ...sleb(seed | 0), 0x21, 0x01, // x = seed
    0x02, 0x40, 0x03, 0x40,              // block, loop
    0x20, 0x00, 0x45, 0x0d, 0x01,        //   if (n == 0) leave
    0x20, 0x01, 0x20, 0x01, 0x41, 13, 0x74, 0x73, 0x21, 0x01, // x ^= x << 13
    0x20, 0x01, 0x20, 0x01, 0x41, 17, 0x76, 0x73, 0x21, 0x01, // x ^= x >>> 17
    0x20, 0x01, 0x20, 0x01, 0x41, 5, 0x74, 0x73, 0x21, 0x01,  // x ^= x << 5
    0x20, 0x00, 0x41, 0x01, 0x6b, 0x21, 0x00,                 // n -= 1
    0x0c, 0x00, 0x0b, 0x0b,              //   again; end loop; end block
    0x20, 0x01, 0x0b,                    // return x
  ];
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f]),      // type: (i32) -> i32
    ...section(3, [0x01, 0x00]),                              // one function of that type
    ...section(7, [0x01, 0x03, 0x72, 0x75, 0x6e, 0x00, 0x00]), // export "run"
    ...section(10, [0x01, ...uleb(code.length), ...code]),
  ]);
}
const validates = (bytes) => { try { return WebAssembly.validate(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...bytes])); } catch { return false; } };

async function features() {
  const f = {
    isolated: self.crossOriginIsolated === true,
    sab: typeof SharedArrayBuffer,
    jspi: typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function',
    memory64: validates(section(5, [0x01, 0x04, 0x01])),
    simd: validates([...section(1, [0x01, 0x60, 0x00, 0x00]), ...section(3, [0x01, 0x00]), ...section(10, [0x01, 0x15, 0x00, 0xfd, 0x0c, ...new Array(16).fill(0), 0x1a, 0x0b])]),
    atomicsWait: typeof Atomics.wait,
    waitAsync: typeof Atomics.waitAsync,
    nestedWorker: typeof Worker,
    cores: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory ?? null,
  };
  try { const m = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }); f.sharedMemory = m.buffer.constructor.name; } catch (e) { f.sharedMemory = 'no: ' + e.message; }
  try { const est = await navigator.storage.estimate(); f.storageQuotaMB = Math.round((est.quota || 0) / 1048576); f.storageUsedMB = Math.round((est.usage || 0) / 1048576); } catch (e) { f.storage = 'no: ' + e.message; }
  try {
    const root = await navigator.storage.getDirectory();
    const file = await root.getFileHandle('lab-probe.bin', { create: true });
    const h = await file.createSyncAccessHandle();
    const block = new Uint8Array(1 << 20);
    const t = performance.now();
    for (let i = 0; i < 64; i++) h.write(block, { at: i << 20 });
    h.flush(); const writeMs = performance.now() - t;
    const t2 = performance.now();
    for (let i = 0; i < 64; i++) h.read(block, { at: i << 20 });
    f.opfs = { write64MBms: Math.round(writeMs), read64MBms: Math.round(performance.now() - t2) };
    h.close(); await root.removeEntry('lab-probe.bin');
  } catch (e) { f.opfs = 'no: ' + (e && e.message || e); }
  say({ features: f });
}

function speed() {
  const rounds = 200_000_000;
  let t = performance.now();
  const run = new WebAssembly.Instance(new WebAssembly.Module(xorshiftModule(2463534242))).exports.run;
  const out = run(rounds);
  const wasmMs = performance.now() - t;
  t = performance.now();
  let x = 2463534242 | 0;
  for (let n = rounds; n !== 0; n--) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; }
  const jsMs = performance.now() - t;
  // Memory-heavy work, which is what an emulated computer mostly does: walk 256 MB in a scattered order.
  const size = 256 << 20; const mem = new Uint32Array(size >> 2); let p = 1, sum = 0;
  t = performance.now();
  for (let i = 0; i < 20_000_000; i++) { p = (Math.imul(p, 1103515245) + 12345) >>> 0; const at = p % mem.length; sum = (sum + mem[at]) | 0; mem[at] = i; }
  const scatterMs = performance.now() - t;
  say({ speed: { rounds, wasmMs: Math.round(wasmMs), jsMs: Math.round(jsMs), same: (out | 0) === (x | 0), scatter20MinMs: Math.round(scatterMs), sum } });
}

/** An emulator that turns the guest's code into WebAssembly makes thousands of small modules. How does the engine cope? */
async function manyModules() {
  const kept = []; const marks = []; let failed = null;
  const t0 = performance.now();
  for (let i = 0; i < 20000; i++) {
    try {
      const run = new WebAssembly.Instance(new WebAssembly.Module(xorshiftModule(1 + i * 2654435761))).exports.run;
      run(2000); kept.push(run);
    } catch (e) { failed = { at: i, why: String(e && e.message || e) }; break; }
    if ((i + 1) % 2000 === 0) { marks.push(Math.round(performance.now() - t0)); say({ modulesSoFar: i + 1, ms: marks[marks.length - 1] }); await pause(0); }
  }
  // Are the early ones still fast (still compiled), or has the engine thrown their fast code away?
  let t = performance.now(); for (let i = 0; i < Math.min(2000, kept.length); i++) kept[i](2000);
  say({ manyModules: { made: kept.length, marksMs: marks, failed, rerunFirst2000Ms: Math.round(performance.now() - t) } });
}

async function fill(kind) {
  const PAGE = 65536, STEP_MB = 64;
  let memory;
  try {
    if (kind === 'plain') memory = new WebAssembly.Memory({ initial: 256, maximum: 65536 });
    else if (kind === 'shared') memory = new WebAssembly.Memory({ initial: 256, maximum: 65536, shared: true });
    else {
      try { memory = new WebAssembly.Memory({ address: 'i64', initial: 256n, maximum: 131072n }); }
      catch { memory = new WebAssembly.Memory({ index: 'i64', initial: 256n, maximum: 131072n }); }
    }
  } catch (e) { say({ fill: kind, cannotCreate: String(e && e.message || e) }); return; }
  let mb = 16; let touched = 0;
  const touch = () => { const v = new Uint8Array(memory.buffer); for (let at = touched; at < v.length; at += 4096) v[at] = 1; touched = v.length; };
  touch();
  for (;;) {
    try { memory.grow(kind === 'big' ? BigInt(STEP_MB * 1048576 / PAGE) : STEP_MB * 1048576 / PAGE); }
    catch (e) { say({ fill: kind, stoppedAtMB: mb, why: String(e && e.message || e) }); return; }
    touch(); mb += STEP_MB;
    say({ fill: kind, usedMB: mb });
    await pause(40); // lets the line above leave before the next step, which may be the one iOS ends the page for
    if (mb >= (kind === 'big' ? 6144 : 4032)) { say({ fill: kind, reachedCeilingMB: mb }); return; }
  }
}

(async () => {
  try {
    if (stage === 0) { await features(); speed(); await manyModules(); }
    else if (stage === 1) await fill('plain');
    else if (stage === 2) await fill('shared');
    else if (stage === 3) await fill('big');
  } catch (e) { say({ workerThrew: String(e && e.stack || e) }); }
  say({ done: true });
})();
