# Same-wifi direct path: protocol as built

Source: `proto.ts` (handshake, records), `messages.ts` (record bodies), `discovery.ts` (announcement), `meeting.ts` (pairing room), `peers.ts` (listener rules). Review: `docs/active/reviews/2026-12-04-mesh-samewifi-security-review.md`. Tests: `tests/mesh/direct-*.test.ts`.

How different builds stay together (unknown fields, `must`): `../PROTOCOL.md`. The handshake and framing below are strict.

## Notation
- `S_new` = the NEWEST set secret the device holds. Older secrets never open the direct door (a removed device keeps every old one).
  A listener never accepts an older one. A DIALLER does use one, for one thing: an announcement under an older secret it holds marks a device that has not heard of a removal. It dials with that secret (so it is that device's listener that accepts its own newest), writes the signed list of devices and the new secret sealed for members, sends and takes nothing else of its own, and closes after 3 s. Both ends still prove membership by signature, so the removed device, which can make such announcements, gets nothing but the knowledge that this device is on the network.
- `slot = floor(unixMs / 900000)`. `K = HMAC-SHA256(S_new, L("slot") | u64be(slot))`.
- `L(x) = "youcoded-mesh/v1/direct2/" x "\0"`. `|` is concatenation. `H` = SHA-256.
- AEAD = AES-256-GCM, 16-byte tag, 12-byte ZERO nonce, a fresh key for every handshake message (one message per key). `HKDF(ikm, salt, info)` = HKDF-SHA256, 32 bytes.
- Device id = first 16 bytes of `H("youcoded-mesh/v1/device-id\0" | Ed25519 signKey)`. `sign`/`verify` = Ed25519 with the device's ROSTER signing key; verifying keys come from the roster (`signKeyFor`: undefined for unknown or removed), never from a message.
- `ephI, ephR` = fresh X25519 public keys; `dh = X25519(skI, ephR) = X25519(skR, ephI)`.

## Handshake (initiator I dials, responder R listens; all messages fixed size)
**M1, I to R, 184 bytes:** `ephI(32) | nonce(16) | AEAD(k1, aad = ephI, devI(16) | t(8) | sig0(64))(104) | mac(32)`
- `t` = I's clock in ms, u64be. `k1 = HKDF(K, nonce, L("k1"))`.
- `sig0 = sign_I(L("sig-I0") | ephI | nonce | t | u64be(slot))`, slot = floor(t / 900000).
- `mac = HMAC(K, L("m1") | ephI | nonce | AEAD-part)` (the first 152 bytes).

**R on M1, in this order, silent close (zero bytes) on any failure:**
1. length is exactly 184;
2. `mac` verifies under one of K for slot-1, slot, slot+1 of R's clock (S_new only);
3. AEAD opens;
4. `devI` is not R itself and `signKeyFor(devI)` exists (current member);
5. `|t - R's clock| <= 120 s`;
6. `sig0` verifies under devI's roster key;
7. `mac` was not seen before (bounded cache, 128 entries, entries kept ~5 min; only messages that passed 1-6 are cached).
Then it computes `th1 = H(M1)`, `dh`, and replies.

**M2, R to I, 128 bytes:** `ephR(32) | AEAD(k2, aad = "", devR(16) | sigR(64))(96)`
- `k2 = HKDF(dh, K, L("k2") | th1)`; `sigR = sign_R(L("sig-R") | th1 | ephR)`.
- I checks: devR is not I, `signKeyFor(devR)` exists, `sigR` verifies. Else it closes.

**M3, I to R, 80 bytes:** `AEAD(k3, aad = "", sigI(64))(80)`
- `th2 = H(M1 | M2)`; `k3 = HKDF(dh, K, L("k3") | th2)`; `sigI = sign_I(L("sig-I") | th2)`.
- R looks `signKeyFor(devI)` up AGAIN (a removal that landed mid-handshake counts) and verifies `sigI`.

**Traffic keys:** `th3 = H(M1 | M2 | M3)`; `i2r = HKDF(dh, K, L("i2r") | th3)`; `r2i = HKDF(dh, K, L("r2i") | th3)`.

**What each signature covers**
- `sig0`: I's ephemeral key, the nonce, I's time and the slot. It proves the sender IS the device it names (review F1) and makes M1 fresh. It does not name R (I does not know R's id before M2).
- `sigR`: `H(M1)` (so I's identity, time, nonce, ephI) and R's own ephR. Binds R's identity to this exchange.
- `sigI`: `H(M1 | M2)` (both ephemerals, both identities). Binds I to this exact exchange.

## Told through the relay (`where.ts`), for computers with a firewall
A computer that drops incoming calls hears no announcement. So each device also tells each other device that is on the relay, in a sealed live frame for that device only (`direct.where`: listening addresses, listener port, a port it will call THAT device from, whether it wants an answer): when the other comes on, when its own addresses change, and again (not sooner than a minute) after a lost connection. The relay reads none of it and no address is written to a log. A device calls only an address that is private AND inside the network of one of its own listening interfaces. It does two things, once each: calls the listener (works when that side can be called), and calls the named port from the port it named, while the other does the same. A stateful firewall that drops silently then takes the other's call for the answer to its own (TCP simultaneous open); the system's re-sends cover whichever side was earlier. In that second case the device with the lower id takes the initiator's part of the handshake below, so the handshake is unchanged. A firewall that answers "refused" instead of dropping would defeat it; those pairs go on through the relay. While such a device is not connected, the same two calls (to the last told address) are made again at each full minute of the clock (a pause after a failed call does not hold these back, and coming back from a sleep or a freeze calls at once), so both devices call together with no server; the two call ports are the told ones plus the minute number modulo eight, the same on both sides, so a try never meets the record a firewall still holds (two minutes) from an earlier unanswered one: after a sleep, or with the internet down. What was told is kept in `direct-last.sealed` (sealed like the keys), and dropped when the device is removed or after four weeks without being told or connected. Each is kept with a mark of the network it was told on (this computer's own address and range, and the router's IPv6 ranges) and called only while that matches.

## Coming back: the knock (`knock.ts`) and Tailscale
The minute calls above are the last resort. A device that starts, wakes, comes to the front or gets new addresses calls what it remembers at once and, if it remembers another device, sends one mDNS question (PTR `_ycmesh._tcp.local`, to 224.0.0.251:5353; an iPhone asks through the system's Bonjour). The question names no device, id or key and is never answered. A computer that hears one from its own network calls that address back, only for devices told on that same network: a member told there, or, for an address nobody has told it about, each remembered device (at most ten such addresses a minute). It first drops a connection from that address that has been silent longer than the pings allow (never one in use), and asks the same question back (at most every 3 s) so that a sender with a firewall calls at the same moment. The knock is a hint only: every connection is proven by the handshake. Usual Linux firewalls let this question in.

The listener's port (21000 to 30999) is made from a secret of the device and the home network's range, so it is the same after a restart there and different elsewhere; another is taken only if it is in use.

A Tailscale address (100.64/10 on an adapter that also holds an `fd7a:115c:a1e0::/48` address, single-host mask) is listened on, told in `direct.where`, and called from any network. It takes callers from 100.64/10 only.

## Records (after M3)
`u32be length | AEAD(key_dir, nonce = 4 zero bytes | u64be counter, aad = "", plaintext)`; counter starts at 0 per direction and advances on each success; a failed open ends the connection. Length 16..8 MiB + 64 KiB, checked before reading the body. Plaintext is one CBOR map (`messages.ts`): `hold {i,g,s,n,l,f}`, `ack {i,r}` (kept / retry / skip), `pass {g,f}`, `ping`. `f` is the sealed link frame, byte-identical to what the relay carries.

## Listener rules (`peers.ts`)
Private-range and Tailscale addresses only (canonical dotted form; no other VPN or bridge interfaces); a caller of the wrong kind for the address it reached is dropped before any read. A connection has `firstMs` (1 s) to deliver the whole 184-byte M1 and `handshakeMs` (5 s) in total. Connections that have not yet passed the keyed check are capped per address (4) and overall (256); connections that HAVE passed it (finishing M3) are capped at 32. More than 184 bytes before M2 is sent, or more than M3 plus encrypted records after, is a protocol error. No HTTP is ever parsed.

## Announcement (`discovery.ts`), UDP multicast 239.255.77.67:47653, TTL 1
`"YCD1"(4) | nonce(8) | port(2, u16be) | mac(16)` = 30 bytes. `mac = HMAC(K, L("announce") | nonce | port | utf8(senderIPv4 dotted))[0..16]`. The sender address is the interface address the packet leaves from; the receiver uses the packet's source address, so a copy re-sent from another address fails. Receivers check size and magic first, then the mac against K for slot-1, slot, slot+1 (S_new only; keys cached per slot). No device id, name, key hash or version. The nonce is fresh per packet, so two packets never look alike. An announcement is a hint only: identity is proven by the handshake.

## Local pairing room (`meeting.ts`)
Key `Km = H(L("local-meet") | meetingPart)` (a different label from the relay's meeting id). Host sends `challenge(16)` first on every connection. Guest answers `gnonce(16) | HMAC(Km, "hello" | challenge | gnonce)(32)`. Host verifies and answers `HMAC(Km, "ack" | challenge | gnonce)(32)`. Then `u32be length | bytes` records, at most 64 KiB, in the clear (the pairing's own key agreement protects them). One guest at a time; one unproven connection per address.

## Known limits, on purpose
- Initiator device id is not forward secret against a later leak of `S_new` (M1 hides it only under K).
- A member behind by one generation gets the news over the direct door (above) and then connects normally. A member that joined after that generation cannot bring it: it never held the older secret.
- The time window needs clocks within two minutes; a device with a worse clock stays on the relay. The other device says so only after two calls sent at least 20 s apart show the same difference (one call may just have waited unread through a sleep).
- Linux delivers a joined multicast group's packets from any interface to a socket bound to it (`IP_MULTICAST_ALL`); the sender-address check and the keyed mac are the guards.
