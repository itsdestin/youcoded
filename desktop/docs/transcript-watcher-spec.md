---
name: Transcript Watcher
description: Architecture of the main-process watcher that turns Claude Code's JSONL transcript into the Chat View's timeline events
---

# Transcript Watcher — Architecture

The Transcript Watcher (`src/main/transcript-watcher.ts`) is a main-process service that tails Claude Code's JSONL transcript file for each session, parses new lines into structured `TranscriptEvent`s, and feeds the Chat View. The transcript is the only source that carries every assistant message in order, including the text between tool calls; hooks have no event for that.

The event list is not repeated here: see `TranscriptEventType` in `desktop/src/shared/types.ts`.

## Data flow

```
Claude Code CLI
  ├─→ writes ~/.claude/projects/{slug}/{sessionId}.jsonl
  │     └─→ TranscriptWatcher (fs.watch + shared poll fallback, byte-offset reads)
  │           └─→ 'transcript-event' → ipc-handlers publish → transcript:event
  │                 → Electron renderer (chat reducer) and remote browser clients
  ├─→ hook scripts (relay.js / relay-blocking.js) → HookRelay (named pipe)
  │     └─→ hook:event → renderer (permission flow; session mapping)
  └─→ PTY output → TerminalView (xterm.js) + prompt detection
```

## Responsibility split

| System | Responsibility |
|---|---|
| **TranscriptWatcher** | Chat timeline state: user messages, assistant text (intermediate and final), tool calls and results, turn completion |
| **HookRelay** | Permission flow (`PermissionRequest` is blocking: the relay holds a socket open until the user decides; `PermissionExpired` on timeout). The first hook event of a session also supplies the Claude session id, `transcript_path` and `cwd`, which is what starts the watcher |
| **PTY / TerminalView** | Raw terminal rendering and detection of Ink menus that have no hook |

## How the watcher works

- **Start and stop.** `ipc-handlers.ts` calls `startWatching(desktopId, claudeId, cwd, transcriptPath)` when a hook event maps a desktop session to a Claude session id. The path comes from Claude Code's own `transcript_path`; the project-slug derivation (`ccProjectSlug`, `src/main/slug-encoding.ts`) is only the fallback. `stopWatching` runs when the session exits.
- **Reading.** Reading starts at offset 0 (catch-up), then follows the file with `fs.watch`; a single shared poll timer covers sessions whose watch is not attached or has missed a notification. `readNewLines` is private and serialized per session, so a byte range is never read twice. Partial trailing lines wait for the next read.
- **Parsing.** `parseTranscriptLine(line, sessionId)` turns one JSONL line into zero or more events.
- **Deduplication.** Claude Code rewrites the same message UUID as content streams in. The watcher remembers recent UUIDs (a two-generation set, `DEDUP_CAP` 500) and, for a repeated UUID, drops only `assistant-text`. Every other event type is re-emitted, and the reducer relies on that (`toolUseId` map semantics for tool events). Note the reducer does NOT absorb a duplicate `user-message`; that stays safe only because reads never repeat a byte range.
- **Emit isolation.** Each emit is wrapped so a throwing listener cannot strand the rest of the batch.
