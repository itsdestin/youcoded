# Versions: how devices running different builds stay together

One rule for everything devices exchange or keep in a shared log: device-list entries, chat (control) entries, key statements, the join-two-groups records (`merge`, `moved`, the sealed pairing bodies) and live messages. The same-wifi handshake and record framing are in `direct/PROTOCOL.md` and are strict.

1. **Unknown fields are ignored**, and kept when an entry is passed on. Known fields with a wrong type are refused. Entry ids and signatures cover every field except `id` and `signature`, known or not.
2. **`must`**: an optional signed list of names on an entry, absent when empty. A reader that does not know every name treats the entry as *not understood* (`UNDERSTANDS` in `crypto/roster.ts`). A build that adds something an older one must not ignore adds a name here.
3. A not-understood entry is still verified, kept and passed on, and takes effect by itself after the update (every log is read again at start).
   - **`add` and `remove` are always obeyed.** A device added with an unknown `must` is a member like any other (keys, signatures, its entries, the Remove button) but *not usable*: no chat is moved to it or started on it from here. A removal and its key change can never be held back.
   - Any other device-list entry has no effect.
   - Entries of a removed device never mark a chat.
   - A marked chat's program is ended (reply and background work), also one still starting; its tab stays on screen with the update sentence.
   - A chat entry has no effect, and **only that chat** says "Update YouCoded to keep using this chat." and is not started, moved or written to here. A chat whose entries are all understood works normally, whichever device wrote them.
   - A key statement is always read.
4. **A new value** of a known choice (takeover reason, relation basis) is the same as not understood. A new setting field or choice (except a **permission mode**, in the setting or in a hand-over: it is kept as unreadable, so the chat starts asking for everything and no earlier, looser mode applies; this holds for a removed device's entries too), a new kind of entry or message, and a new state on one line of a list are ignored (that line only). A request with an unknown operation is answered "update needed", never taken for another one.
5. **Limits**: at most 8 `must` names of 64 characters, and 16 KB of unknown data per entry: unknown fields at any depth, the value of a setting this build does not read, and the whole body of an unknown kind. Over that the entry is refused.

6. **A newer build shows itself only by what it signs.** `hello` states `frames`, the live-message version the device speaks, and is written again when an update raises it; that, or a `super-host` statement this build cannot read, puts "Update YouCoded" on that device's row. A message that cannot be read is dropped and says nothing about anyone. So a build that raises the message version must keep sending the device list in the old one, or older devices never hear its `hello`.

## What this cannot do

Every member holds the same chat key. A `must` can keep an older device from acting, but **not from receiving** chats or reading them: a new limit on what a device may *see* needs its own key change, delivered in the same step (as removal does).

## Stopping a folder outside YouCoded Projects

It has no project name record, so "Stop syncing" adds a random token to the setting `stops` under `rec:project:id:<project id>` (for one of YouCoded's own projects also under its name, the same token); every device that has that id stops it and sets its history aside. A person's "sync it again" adds the tokens it has SEEN to `onAgain`; both settings only grow (merge "union"), and a project is stopped while a token in `stops` is not in `onAgain`, so a stop the presser had not seen wins. Every device that had stopped then shares it again with a fresh history. Two such histories are joined without asking only when both hold the same files, or one side still holds exactly what it held at the Stop and the other only added to or edited it; anything else (both changed, something removed, or different at the Stop) is asked as "same project?". (`stopped: true` is the older one-way form, token `0`.) "Remove" stops the removing device only and writes nothing: the project then counts as not on that device until a person there chooses to sync it again. Another device's request to share a project that is removed here is refused; a stopped one is offered like one never synced, and is shared only once the asker's `onAgain` has arrived. Each press also writes the tokens it lifted to `keeping` under `rec:project:id:<project id>:<its device id>`; a press that comes to nothing empties its own and adds a new stop only when no other device's `keeping` holds those tokens. After a Stop, every `files.tip` carries `stopped: <the tree the sender held when stopped>`. A device that changed nothing itself works out by the same rule whether the sender will join: it waits if so, and asks if not. Nothing is asked until a tip of the sender's has been heard, and while the device that is to join is off the waiting one shows as waiting. The stop added for a press that came to nothing has a token beginning `u-`; unlike a person's Stop it is also lifted by a press made before it that has not had its turn yet.

A folder that starts syncing on a device (however it came to) is put on that device's project list at the same moment.

A build that reads an unreadable permission mode never writes its own strictest mode over it.

A project record that cannot be read is put back from its second copy or from another device's stop, else set aside (`.damaged`). A stop by name is still known from the device's own stop note for that folder.

## Files and live messages

Everything between two devices shares one connection, queued first in, first out beyond the sender (at the relay, or in a slow wifi), so file bytes are held to what the link carries in about half a second (`bulk-pace.ts`, one limit per other device and direction, for the relay and the same-wifi path alike). A question asked meanwhile is answered behind those bytes: the asker keeps waiting while the other device is still sending, and a late answer never counts that device as off. After a quiet spell the limit starts small again. The side that moves the file keeps the limit: the asker of `fetch.get` and `files.large-get`, the sender of `files.bundle-chunk`. Two transfers with the same device take turns for the room. A lost or late piece is only asked for again: what the other side supports is never guessed from silence (nothing older than this was released; from the first release on, a side says what it supports).

- `fetch.get`: `size` varies from request to request (31 to 744 KiB, each dividing the larger ones) and `index` counts in that size.
- `files.large-get`: `at` and `len` name the bytes wanted inside the 768 KiB piece `index`; the answer echoes `at`.
- `files.bundle-chunk` carries `at` (byte offset), `total` and `bytes`: any whole number of 31 KiB units up to 744 KiB (the last piece ends the bundle). `files.bundle-have` has one bit per unit, so a resumed or re-cut transfer sends only what is missing, in whatever sizes fit then.
- Chat copies answering a `want`: the sender keeps the same limit, releases it on the other device's `rep.ack`, and makes batches of 60 to 640 KiB. No change on the wire. A chat open on the asking device always gets one batch. A repeated `want` for lines still arriving is ignored.
- Stored messages: `fetch-after` carries `max`, the frame bytes wanted in one reply (by the same limit, up to 4 MiB; one page at a time, or four smaller ones while replies stay under 16 KiB). A relay from before `max` ignores it and answers up to 4 MiB; a relay with it answers an app without it as before. One frame is never split.
- Not paced: a device's own durable sends (new lines, the parts of a long line at 512 KiB each). They go one `hold` at a time, so a live message from that device waits behind at most one frame (under 1 MiB). A watched chat's upload already sends one piece at a time.