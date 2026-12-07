// net-commands.ts — network commands for the iPhone's built-in shell: nslookup/host/dig, ifconfig/ip, nc -z, ping,
// and netscan (which also answers `arp -a` and `ip neigh`).
//
// WHY (2026-12-07, Destin's first week on a real iPhone, card #89): asked to "check on my network", the assistant
// tried `ip neigh` and `arp -a`, got "command not found" twice and gave up. An iPhone cannot run those programs, but
// the app itself can do most of what they do, so each is rebuilt here in JavaScript.
//
// Two things here need the phone itself, and are asked of the app through `askApp` (adapter.ts relays it):
//   - real ping (ICMP). Node has no way to send one. Without the app, "is it there?" is answered by knocking on a
//     few common ports instead: a device that refuses the knock is just as present as one that accepts it.
//   - devices that announce themselves (TVs, speakers, light hubs, printers). iOS only lets its own browser hear those.
// What an iPhone can never give: hardware (MAC) addresses. iOS hides them from every app, so there is no maker column.
import dns from 'dns';
import net from 'net';
import os from 'os';
import { defineCommand } from 'just-bash';

/** Ask the app (the Swift shell) for something only the phone can do. Rejects when there is no app or it refuses. */
export type AskApp = <T>(method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<T>;

type Result = { stdout: string; stderr: string; exitCode: number };
const ok = (stdout: string): Result => ({ stdout, stderr: '', exitCode: 0 });
const fail = (stderr: string, exitCode = 1): Result => ({ stdout: '', stderr: stderr.endsWith('\n') ? stderr : stderr + '\n', exitCode });

const isIPv4 = (s: string) => net.isIPv4(s);

/** This phone's own IPv4 addresses on real networks (Wi-Fi is en0; cellular and tunnels are left out of scans). */
function localV4(): Array<{ name: string; address: string; netmask: string }> {
  const out: Array<{ name: string; address: string; netmask: string }> = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address, netmask: a.netmask });
  }
  return out;
}

async function toAddress(host: string): Promise<string> {
  if (isIPv4(host)) return host;
  const found = await dns.promises.lookup(host, { family: 4 });
  return found.address;
}

/** Knock on one port. 'open' and 'refused' both prove a device is there; 'silent' proves nothing. */
function knock(address: string, port: number, timeoutMs: number): Promise<{ state: 'open' | 'refused' | 'silent'; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const s = net.connect({ host: address, port });
    const done = (state: 'open' | 'refused' | 'silent') => { s.destroy(); resolve({ state, ms: Date.now() - started }); };
    s.setTimeout(timeoutMs, () => done('silent'));
    s.once('connect', () => done('open'));
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ECONNREFUSED' ? 'refused' : 'silent'));
  });
}

const KNOCK_PORTS = [80, 443, 22, 62078];
/** Is anything at this address? The time of the first answer, or null. */
async function knockAny(address: string, timeoutMs: number): Promise<number | null> {
  const tries = await Promise.all(KNOCK_PORTS.map((p) => knock(address, p, timeoutMs)));
  const answered = tries.filter((t) => t.state !== 'silent').map((t) => t.ms);
  return answered.length ? Math.min(...answered) : null;
}

async function inBatches<T, R>(items: T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(run)));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------

function lookupCommand(name: 'nslookup' | 'host' | 'dig') {
  return defineCommand(name, async (args) => {
    const words = args.filter((a) => !a.startsWith('-') && !a.startsWith('+') && !a.startsWith('@'));
    const target = words[0];
    if (!target) return fail(`usage: ${name} NAME-or-ADDRESS [TYPE]   (TYPE: A, AAAA, MX, TXT, NS, CNAME, PTR)`, 2);
    const type = (words[1] ?? (net.isIP(target) ? 'PTR' : 'A')).toUpperCase();
    try {
      const lines: string[] = [];
      if (type === 'PTR') {
        for (const n of await dns.promises.reverse(target)) lines.push(`${target} name ${n}`);
      } else if (type === 'A' || type === 'AAAA') {
        // The phone's own name lookup first: it also knows names on the home network (something.local).
        const found = await dns.promises.lookup(target, { all: true }).catch(() => []);
        for (const a of found) if ((type === 'A') === (a.family === 4)) lines.push(`${target} has ${a.family === 4 ? 'address' : 'IPv6 address'} ${a.address}`);
        if (!lines.length) {
          const list = type === 'A' ? await dns.promises.resolve4(target) : await dns.promises.resolve6(target);
          for (const a of list) lines.push(`${target} has ${type === 'A' ? 'address' : 'IPv6 address'} ${a}`);
        }
      } else if (type === 'MX') {
        for (const m of await dns.promises.resolveMx(target)) lines.push(`${target} mail is handled by ${m.priority} ${m.exchange}`);
      } else if (type === 'TXT') {
        for (const t of await dns.promises.resolveTxt(target)) lines.push(`${target} descriptive text "${t.join('')}"`);
      } else if (type === 'NS') {
        for (const n of await dns.promises.resolveNs(target)) lines.push(`${target} name server ${n}`);
      } else if (type === 'CNAME') {
        for (const n of await dns.promises.resolveCname(target)) lines.push(`${target} is an alias for ${n}`);
      } else {
        return fail(`${name}: record type ${type} is not supported here (A, AAAA, MX, TXT, NS, CNAME, PTR are)`, 2);
      }
      if (!lines.length) return fail(`${name}: no ${type} record found for ${target}`);
      return ok(lines.join('\n') + '\n');
    } catch (e) {
      return fail(`${name}: could not look up ${target}: ${(e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? e}`);
    }
  });
}

function describeInterfaces(): string {
  const lines: string[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!list?.length) continue;
    lines.push(`${name}:${list[0].internal ? ' (this phone only)' : ''}`);
    for (const a of list) lines.push(`    ${a.family === 'IPv4' ? 'inet' : 'inet6'} ${a.address}  netmask ${a.netmask}`);
  }
  return lines.join('\n') + '\n' + 'On an iPhone, en0 is Wi-Fi and pdp_ip0 is the mobile network. Hardware (MAC) addresses are hidden by iOS.\n';
}

const ifconfig = defineCommand('ifconfig', async () => ok(describeInterfaces()));

function ipCommand(scan: () => Promise<Result>) {
  return defineCommand('ip', async (args) => {
    const what = args.find((a) => !a.startsWith('-')) ?? 'addr';
    if (/^(a|addr|address|link|l)$/.test(what)) return ok(describeInterfaces());
    if (/^(n|neigh|neighbor|neighbour)$/.test(what)) return scan();
    if (/^(r|route)$/.test(what)) return fail('ip route: an iPhone does not show its routing table to apps. `ip addr` shows this phone\'s addresses; the router is usually the first address of the same network.');
    return fail(`ip: only "ip addr" and "ip neigh" exist in the built-in shell (got "${what}")`, 2);
  });
}

const nc = defineCommand('nc', async (args) => {
  let timeoutMs = 3000;
  let zero = false;
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-w' || a === '-G') timeoutMs = Math.max(200, Number(args[++i]) * 1000 || 3000);
    else if (/^-[a-zA-Z]+$/.test(a)) { if (a.includes('z')) zero = true; if (/[lukUe]/.test(a)) return fail('nc: the built-in shell can only check whether a port is open: nc -z HOST PORT [PORT...] (ranges like 20-25 work). Use curl to talk to a web service.', 2); }
    else words.push(a);
  }
  const [host, ...portWords] = words;
  if (!zero || !host || !portWords.length) return fail('usage: nc -z [-w SECONDS] HOST PORT [PORT...]   (checks whether each port is open; ranges like 20-25 work)', 2);
  const ports: number[] = [];
  for (const w of portWords) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(w);
    if (!m) return fail(`nc: not a port: ${w}`, 2);
    for (let p = Number(m[1]); p <= Number(m[2] ?? m[1]); p++) ports.push(p);
  }
  if (ports.length > 1024) return fail('nc: at most 1024 ports in one command', 2);
  let address: string;
  try { address = await toAddress(host); } catch { return fail(`nc: could not find ${host}`); }
  const results = await inBatches(ports, 64, async (p) => ({ p, r: await knock(address, p, timeoutMs) }));
  const lines = results.map(({ p, r }) => r.state === 'open'
    ? `Connection to ${host} port ${p} succeeded (open)`
    : `${host} port ${p}: ${r.state === 'refused' ? 'closed (the device answered and refused)' : 'no answer'}`);
  const anyOpen = results.some((x) => x.r.state === 'open');
  // Like the real nc, the report goes to stderr; the exit code says whether anything was open.
  return { stdout: '', stderr: lines.join('\n') + '\n', exitCode: anyOpen ? 0 : 1 };
});

function pingCommand(askApp: AskApp) {
  return defineCommand('ping', async (args) => {
    let count = 4;
    let timeoutMs = 1000;
    let host = '';
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-c') count = Math.min(20, Math.max(1, Number(args[++i]) || 4));
      else if (a === '-W' || a === '-t') timeoutMs = Math.min(10_000, Math.max(200, (Number(args[++i]) || 1) * 1000));
      else if (a === '-i' || a === '-s') i++;
      else if (!a.startsWith('-')) host = a;
    }
    if (!host) return fail('usage: ping [-c COUNT] [-W SECONDS] HOST', 2);
    let address: string;
    try { address = await toAddress(host); } catch { return fail(`ping: cannot resolve ${host}: unknown host`, 68); }
    let replies: Array<number | null>;
    let how = '';
    try {
      replies = (await askApp<{ replies: Array<number | null> }>('netPing', { address, count, timeoutMs }, count * (timeoutMs + 300) + 3000)).replies;
    } catch {
      // No app to send a real ping (or it could not): knock on common ports instead and say so.
      how = ' (no real ping available here: answered by knocking on common ports instead)';
      replies = [];
      for (let i = 0; i < count; i++) replies.push(await knockAny(address, timeoutMs));
    }
    const lines = [`PING ${host} (${address})${how}`];
    replies.forEach((ms, i) => lines.push(ms === null ? `Request timeout for seq ${i}` : `reply from ${address}: seq=${i} time=${ms.toFixed(ms < 10 ? 1 : 0)} ms`));
    const got = replies.filter((r): r is number => r !== null);
    lines.push('', `--- ${host} ping statistics ---`, `${replies.length} packets transmitted, ${got.length} received, ${Math.round(100 * (1 - got.length / replies.length))}% packet loss`);
    if (got.length) lines.push(`round-trip min/avg/max = ${Math.min(...got).toFixed(1)}/${(got.reduce((a, b) => a + b, 0) / got.length).toFixed(1)}/${Math.max(...got).toFixed(1)} ms`);
    return { stdout: lines.join('\n') + '\n', stderr: '', exitCode: got.length ? 0 : 2 };
  });
}

interface Announced { name: string; type: string; addresses: string[]; port?: number }
/** What a service type means to a person. Unknown types are shown as they are. */
const KINDS: Record<string, string> = {
  '_airplay._tcp': 'AirPlay (Apple TV, smart TV or speaker)', '_raop._tcp': 'AirPlay audio', '_googlecast._tcp': 'Chromecast / Google TV / Google speaker',
  '_hap._tcp': 'HomeKit accessory', '_homekit._tcp': 'HomeKit', '_matter._tcp': 'Matter smart-home device', '_matterc._udp': 'Matter device waiting to be set up',
  '_hue._tcp': 'Philips Hue bridge', '_spotify-connect._tcp': 'Spotify Connect speaker', '_sonos._tcp': 'Sonos speaker', '_amzn-wplay._tcp': 'Amazon Fire TV',
  '_ipp._tcp': 'printer', '_ipps._tcp': 'printer', '_printer._tcp': 'printer', '_pdl-datastream._tcp': 'printer', '_scanner._tcp': 'scanner', '_uscan._tcp': 'scanner',
  '_smb._tcp': 'file sharing (Windows/Mac/NAS)', '_afpovertcp._tcp': 'file sharing (Mac)', '_ssh._tcp': 'remote login (a computer)', '_sftp-ssh._tcp': 'file transfer (a computer)',
  '_rfb._tcp': 'screen sharing (a computer)', '_http._tcp': 'web page', '_https._tcp': 'web page', '_home-assistant._tcp': 'Home Assistant', '_companion-link._tcp': 'Apple device',
  '_device-info._tcp': 'device details', '_workstation._tcp': 'computer', '_mqtt._tcp': 'MQTT broker (smart home)', '_esphomelib._tcp': 'ESPHome smart-home device',
  '_androidtvremote2._tcp': 'Android TV / Google TV', '_roku-rcp._tcp': 'Roku', '_nvstream._tcp': 'game streaming PC', '_daap._tcp': 'music library', '_touch-able._tcp': 'Apple remote',
};
/** The types asked for. They must also be listed in the app's NSBonjourServices (ios/project.yml), or iOS hides them. */
export const DISCOVERY_TYPES = Object.keys(KINDS);

function scanner(askApp: AskApp) {
  return async (): Promise<Result> => {
    const mine = localV4().filter((a) => !a.name.startsWith('pdp_ip') && !a.name.startsWith('utun') && !a.name.startsWith('ipsec'));
    const me = mine.find((a) => a.name === 'en0') ?? mine[0];
    if (!me) return fail('netscan: this phone is not on a Wi-Fi network right now (only the mobile network, which has no neighbours to find).');
    // WHY only the 254 addresses around this phone: a home network is that size, and a larger one would take minutes.
    const base = me.address.split('.').slice(0, 3).join('.');
    const notes: string[] = [];

    const announcedP = askApp<{ services: Announced[] }>('netDiscover', { types: DISCOVERY_TYPES, seconds: 4 }, 12_000)
      .then((r) => r.services, () => { notes.push('Devices that announce themselves (TVs, speakers, hubs) could not be listed here.'); return [] as Announced[]; });
    const aliveP = askApp<{ alive: Array<{ address: string; ms: number }> }>('netSweep', { base, timeoutMs: 1500 }, 10_000)
      .then((r) => r.alive, async () => {
        notes.push('Found by knocking on common ports (no real ping available here), so a device that ignores those is missed.');
        const all = Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`);
        const found = await inBatches(all, 48, async (address) => ({ address, ms: await knockAny(address, 700) }));
        return found.filter((f): f is { address: string; ms: number } => f.ms !== null);
      });
    const [announced, alive] = await Promise.all([announcedP, aliveP]);

    const byAddress = new Map<string, { ms?: number; names: Set<string>; kinds: Set<string> }>();
    const row = (address: string) => { let r = byAddress.get(address); if (!r) byAddress.set(address, r = { names: new Set(), kinds: new Set() }); return r; };
    for (const a of alive) row(a.address).ms = a.ms;
    const nowhere: Announced[] = [];
    for (const s of announced) {
      const v4 = s.addresses.filter(isIPv4);
      if (!v4.length) { nowhere.push(s); continue; }
      for (const address of v4) { const r = row(address); r.names.add(s.name); r.kinds.add(KINDS[s.type] ?? s.type); }
    }
    // The router usually knows each device's own name; ask it. A device it has no name for simply gets none.
    await inBatches([...byAddress.keys()], 32, async (address) => {
      try { for (const n of await dns.promises.reverse(address)) row(address).names.add(n); } catch { /* benign: no name on record for this address */ }
    });

    const sorted = [...byAddress.entries()].sort((a, b) => Number(a[0].split('.')[3]) - Number(b[0].split('.')[3]));
    const lines = [`Devices on this Wi-Fi network (${base}.0/24), seen from this iPhone (${me.address}):`, ''];
    for (const [address, r] of sorted) {
      const tag = address === me.address ? 'this iPhone' : [...r.names].join(', ') || '(no name given)';
      lines.push(`${address.padEnd(16)}${tag}${r.kinds.size ? `  —  ${[...r.kinds].join('; ')}` : ''}`);
    }
    if (!sorted.length) lines.push('(nothing answered)');
    if (nowhere.length) {
      lines.push('', 'Announced, but their address could not be read:');
      for (const s of nowhere) lines.push(`  ${s.name}  —  ${KINDS[s.type] ?? s.type}`);
    }
    lines.push('', `${sorted.length} address${sorted.length === 1 ? '' : 'es'} answered.`, ...notes,
      'An iPhone cannot see hardware (MAC) addresses, so the maker of an unnamed device is not known. To learn more about one: `nc -z ADDRESS 22 80 443 554 1883 8008 8009 8123 9100` shows which services it offers; `curl -sI http://ADDRESS` reads its web page header.');
    return ok(lines.join('\n') + '\n');
  };
}

/** Every network command of the built-in shell. `arp` and `ip neigh` run the same scan as `netscan`. */
export function networkCommands(askApp: AskApp) {
  const scan = scanner(askApp);
  return [
    lookupCommand('nslookup'), lookupCommand('host'), lookupCommand('dig'),
    ifconfig, ipCommand(scan), nc, pingCommand(askApp),
    defineCommand('netscan', scan),
    defineCommand('arp', scan),
  ];
}

/** Their names, for the help text and the tests. */
export const NETWORK_COMMAND_NAMES = ['nslookup', 'host', 'dig', 'ifconfig', 'ip', 'nc', 'ping', 'netscan', 'arp'] as const;
