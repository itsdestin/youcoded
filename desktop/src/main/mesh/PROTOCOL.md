# Versions: how devices running different builds stay together

One rule for everything devices exchange or keep in a shared log: device-list entries, chat (control) entries, key statements, the join-two-groups records (`merge`, `moved`, the sealed pairing bodies) and live messages. The same-wifi handshake and record framing are in `direct/PROTOCOL.md` and are strict.

1. **Unknown fields are ignored**, and kept when an entry is passed on. Known fields with a wrong type are refused. Entry ids and signatures cover every field except `id` and `signature`, known or not.
2. **`must`**: an optional signed list of names on an entry, absent when empty. A reader that does not know every name treats the entry as *not understood* (`UNDERSTANDS` in `crypto/roster.ts`). A build that adds something an older one must not ignore adds a name here.
3. A not-understood entry is still verified, kept and passed on, and takes effect by itself after the update (every log is read again at start).
   - **`add` and `remove` are always obeyed.** A device added with an unknown `must` is a member like any other (keys, signatures, its entries, the Remove button) but *not usable*: no chat is moved to it or started on it from here. A removal and its key change can never be held back.
   - Any other device-list entry has no effect.
   - A chat entry has no effect, and **only that chat** says "Update YouCoded to keep using this chat." and is not started, moved or written to here. A chat whose entries are all understood works normally, whichever device wrote them.
   - A key statement is always read.
4. **A new value** of a known choice (takeover reason, relation basis) is the same as not understood. A new setting field or choice, a new kind of entry or message, and a new state on one line of a list are ignored (that line only). A request with an unknown operation is answered "update needed", never taken for another one.
5. **Limits**: at most 8 `must` names of 64 characters, and 16 KB of unknown fields per entry (the whole body for an unknown kind). Over that the entry is refused.

## What this cannot do

Every member holds the same chat key. A `must` can keep an older device from acting, but **not from receiving** chats or reading them: a new limit on what a device may *see* needs its own key change, delivered in the same step (as removal does).
