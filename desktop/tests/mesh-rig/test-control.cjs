// TEST ONLY: the two-computer rig's control surface, loaded INTO a rig backend with `node -r` (rig.ts). Nothing in the app knows it exists.
// It lets the rig drive a running backend (create a set, pair, send, remove, go offline) the way a screen would.
//
// SAFETY: binds 127.0.0.1 on a random port; every request needs `Authorization: Bearer <token>` (compared in constant
// time; the token comes from the environment the rig made and is never logged); a request with an `Origin` header is
// refused (a web page cannot drive it); one JSON object per request; bodies capped. The port is announced once on stdout
// as `YOUCODED_MESH_TEST_CONTROL <port>`: a port is not a secret.
// It returns identifiers and pairing messages the rig must move. It can show the typed pairing code (a person would read
// it off the screen): the rig keeps it out of every log, and this file never logs request or response bodies.
'use strict';
const Module = require('module');
const path = require('path');
const http = require('http');
const { timingSafeEqual } = require('crypto');

const MAX_BODY = 8 * 1024 * 1024;
const b64 = (b) => b.toString('base64');
const unb64 = (s) => Buffer.from(String(s ?? ''), 'base64');

// WHY read and removed at load: every terminal the backend starts inherits its environment.
const token = process.env.YOUCODED_MESH_TEST_TOKEN;
delete process.env.YOUCODED_MESH_TEST_TOKEN;

/** Ways to drive a running service that no screen needs (tests/mesh/test-verbs.ts is the same for the unit world). */
const verbs = {
  async repCreate(mesh, svc, nonce, chatId) {
    const { rep, setId } = svc.repParts();
    const n = nonce.subarray(0, 16); const version = mesh.need('replicator/directory').deriveRootId(setId, chatId, Buffer.from(svc.status().deviceId, 'hex'), n);
    await rep.createVersion({ version, chatId, runtime: 'claude-code', parent: null, forkLine: null, forkHash: null, token: null, nonce: n });
    return version;
  },
  async repAppend(svc, version, lines) {
    const { rep, store } = svc.repParts();
    const h = await store.head(await rep.localId(version));
    return rep.appendLocal(version, lines, { lines: h.lines, hash: h.hash });
  },
  async repRead(svc, version, from, to) {
    const { rep, store } = svc.repParts();
    const r = await store.read(await rep.localId(version), 0, from, to);
    if (r === 'evicted') throw new Error('evicted');
    return r;
  },
  async repVerify(svc, version) {
    const { rep, store } = svc.repParts();
    return (await store.verify(await rep.localId(version))).ok;
  },
  /** Append `n` valid roster entries (renames) one by one, each fsynced, to give a kill something to interrupt. */
  async stressAppend(mesh, svc, n) {
    const { makeRenameEntry, seenForNextEntry } = mesh.need('crypto/roster');
    const id = svc.id;
    let done = 0;
    for (let i = 0; i < n; i++) {
      await svc.roster.append(makeRenameEntry(id, `stress-${i}`, seenForNextEntry(svc.roster.entries, id.deviceId), Date.now()));
      done++;
    }
    return done;
  },
};

async function route(mesh, svc, path, q) {
  switch (path) {
    // removedHere: the device knows (from its own roster or a checked statement) that it was removed. The relay state alone cannot say: after a checked removal the relay client stops trying and reads 'backoff'.
    case '/status': return { ...svc.status(), removedHere: svc.removedHere() };
    case '/create-set': await svc.createSet(); return { ok: true };
    case '/pair/open': return { ...svc.openPairing() };
    // Through the relay's meeting point (the product path); the direct routes below stay as the hostile-pipe test carrier.
    case '/pair/open-relay': return { ...(await svc.openPairingViaRelay()) };
    case '/pair/join-relay': await svc.joinWithCode(String(q.code)); return { ok: true };
    case '/pair/join-decide': return { out: svc.joinDecide(q.approve === true).map(b64) };
    case '/pair/join-status': return { ...svc.joinStatus() };
    case '/pair/state': return { ...svc.pairingState() };
    case '/pair/prompt': return { prompt: svc.pairingPrompt() };
    case '/pair/msg': return { out: (await svc.hostPairingMessage(String(q.conn), unb64(q.b64))).map(b64) };
    case '/pair/decide': return { out: (await svc.hostPairingDecide(String(q.conn), q.approve === true)).map(b64) };
    case '/pair/join': return { first: b64(svc.joinStart({ room: Buffer.from(String(q.room), 'hex'), code: String(q.code) })) };
    case '/pair/join-msg': { const r = await svc.joinMessage(unb64(q.b64)); return { out: r.out.map(b64), stage: r.stage, sas: r.sas, done: r.done, failed: r.failed }; }
    case '/send': return { ...(await svc.sendNote(String(q.text), q.to ? String(q.to) : undefined)) };
    case '/inbox': return { items: svc.inbox };
    case '/remove': return { ok: true, outcome: await svc.removeDevice(String(q.device)) };
    case '/rename': return { ...(await svc.renameThisDevice(String(q.name))) };
    case '/reset-position': await svc.resetReadPosition(); return { ok: true };
    case '/offline': svc.setOffline(q.offline !== false); return { ok: true };
    case '/stress-append': return { done: await verbs.stressAppend(mesh, svc, Number(q.n) || 0) };
    // The replicator (only when the process was started with YOUCODED_MESH_REPLICATOR=1): lines travel as base64.
    case '/rep/create': return { ok: true, version: (await verbs.repCreate(mesh, svc, Buffer.from(String(q.nonce), 'hex'), String(q.chat ?? 'rig:chat'))).toString('hex') };
    case '/rep/append': return { ...(await verbs.repAppend(svc, Buffer.from(String(q.version), 'hex'), (Array.isArray(q.lines) ? q.lines : []).map(unb64))) };
    case '/rep/heads': return { heads: await svc.repHeads() };
    case '/rep/read': return { lines: (await verbs.repRead(svc, Buffer.from(String(q.version), 'hex'), Number(q.from) || 0, Number(q.to) || 0)).map(b64), ok: await verbs.repVerify(svc, Buffer.from(String(q.version), 'hex')) };
    // The READ PATH (read only): the chat list rows and a chat's lines, as a chat list / chat view will later ask for them; and the feed's status.
    case '/chats': return { chats: await svc.chats(), feed: svc.chatFeedStatus() };
    case '/chat/lines': return { lines: (await svc.chatLines(String(q.version), Number(q.from) || 0, Number(q.to) || 0)).map(b64) };
    // Show a chat that runs on another device in an app window (engine plumbing; no screen asks for this yet). The window gets the chat as an ordinary session.
    case '/watch/open': {
      const app = mesh.watcher(); if (!app) throw Object.assign(new Error('no app window layer'), { status: 409 });
      const proxy = svc.watchChat(String(q.host), String(q.version));
      return { ...(await app.show(proxy, { windowId: q.window === undefined ? undefined : Number(q.window), name: q.name === undefined ? undefined : String(q.name) })) };
    }
    case '/watch/close': mesh.watcher()?.close(String(q.sessionId)); return { ok: true };
    case '/direct/info': return { port: svc.directPort() };
    case '/direct/dial': svc.directDial(String(q.host), Number(q.port)); return { ok: true };
    case '/feed/poke': await svc.chatFeedPoke(); return { ok: true };
    default: throw Object.assign(new Error('no such route'), { status: 404 });
  }
}

async function startTestControl(mesh, current, token) {
  const want = Buffer.from(token);
  const server = http.createServer((req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const got = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (req.headers.origin || got.length !== want.length || !timingSafeEqual(got, want)) return reply(401, { error: 'unauthorized' });
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) req.destroy(); else chunks.push(c); });
    req.on('end', () => {
      void (async () => {
        try {
          const q = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
          reply(200, await route(mesh, current(), (req.url ?? '/').split('?')[0], q));
        } catch (e) {
          const status = e.status ?? 500;
          // The message of an error thrown by our own code (never a body or a key): a fixed phrase per cause.
          reply(status, { error: e instanceof Error ? e.message : 'failed' });
        }
      })();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address()).port;
  console.log(`YOUCODED_MESH_TEST_CONTROL ${port}`);
  server.unref();
}

// The service is the app's own: its start() is wrapped as boot-hook.ts loads it, and the server opens once it is up.
let svcNow = null, opened = false;
const load = Module._load;
Module._load = function (request, parent, isMain) {
  const loaded = load.apply(this, arguments);
  if (token && token.length >= 32 && request === './service' && parent?.filename.endsWith(path.join('mesh', 'boot-hook.js')) && !loaded.MeshService.prototype.rigWrapped) {
    const root = path.dirname(parent.filename);
    const mesh = { need: (m) => require(path.join(root, m)), watcher: () => require(path.join(root, 'watch', 'app-bridge')).meshWatcher() };
    const proto = loaded.MeshService.prototype; const start = proto.start;
    proto.rigWrapped = true;
    proto.start = async function () {
      await start.apply(this);
      if (!this.o.relayUrl) return; // the switch-over's trial start
      svcNow = this;
      if (!opened) { opened = true; await startTestControl(mesh, () => svcNow, token); }
    };
  }
  return loaded;
};
