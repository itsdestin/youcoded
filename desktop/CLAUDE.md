# YouCoded

Electron + React app that wraps Claude Code CLI in a GUI.

## Architecture

- `src/main/` — Electron main process (session manager, hook relay, IPC)
- `src/renderer/` — React frontend
- `hook-scripts/` — Relay scripts that Claude Code hooks shell out to
- `scripts/` — Build and setup scripts

## Key Concepts

- **SessionManager** (`src/main/session-manager.ts`) — PTY pool, spawns/kills Claude Code processes
- **TranscriptWatcher** (`src/main/transcript-watcher.ts`) — Watches Claude Code's JSONL transcript files via `fs.watch` with byte-offset reading. Parses new lines into `TranscriptEvent` objects and emits them to the renderer. This is the **primary source of chat timeline state** — user messages, assistant text (including intermediate messages between tool calls), tool calls, and tool results all come from here. See `docs/transcript-watcher-spec.md` for full spec.
- **HookRelay** (`src/main/hook-relay.ts`) — Named pipe server receiving hook events from relay.js. Now used **only for permission flow** (`PermissionRequest`/`PermissionExpired`) and session initialization detection. All other chat state comes from the TranscriptWatcher.
- **HookDispatcher** (`src/renderer/state/hook-dispatcher.ts`) — Maps hook events to chat actions. Only handles `PermissionRequest` and `PermissionExpired` — all other hook types return null (chat state comes from transcript events instead).
- **IPC** — Electron contextBridge connects main process to React renderer
- **Preload** (`src/main/preload.ts`) — IPC channel constants are inlined (not imported) because Electron's sandboxed preload cannot resolve relative imports
- **TerminalRegistry** (`src/renderer/hooks/terminal-registry.ts`) — Coordinates xterm.js instances, screen buffer reads, and write-completion notifications. Permission prompt detection depends on the write-callback pub/sub here — do not bypass it by reading the buffer on raw `pty:output` events
- **PermissionMode** (`src/shared/types.ts`) — `'normal' | 'auto-accept' | 'plan' | 'auto' | 'bypass'`. The StatusBar permission chip (`StatusBar.tsx`, `PERMISSION_DISPLAY` — always the second chip) cycles through these on click by sending Shift+Tab (`\x1b[Z`) to the PTY. `bypass` only appears in sessions created with `skipPermissions: true`. `auto` (CC v2.1.83+ classifier-backed mode) only appears when the active session is on Opus 4.7 1M — Anthropic gates it by plan/model so showing it elsewhere would be a click-but-nothing-happens state. Mode detection is PTY screen-scrape (`'auto mode on'`, `'accept edits on'`, etc.) and the optimistic UI state is corrected by that watcher within ~1 tick if the user's local cycle order disagrees with CC's.
- **RemoteServer** (`src/main/remote-server.ts`) — HTTP + WebSocket server for remote browser access. Handles auth tokens, PTY buffer replay, hook event relay, transcript event relay, and cross-device session sync
- **RemoteConfig** (`src/main/remote-config.ts`) — Reads/writes `~/.claude/youcoded-remote.json` for port, password hash, and Tailscale trust settings
- **SkillScanner** (`src/main/skill-scanner.ts`) — Scans installed skills in three passes (the header of `skill-scanner.ts` is the source of truth): (1) generic plugin scan of `~/.claude/plugins/<slug>/skills/`, (2) plugins listed in `~/.claude/plugins/installed_plugins.json`, (3) user-authored skills in `~/.claude/skills/`
- **LocalSkillProvider** (`src/main/skill-provider.ts`) — Skill marketplace backend: discovery, search, install, uninstall, overrides, sharing. The class itself is the type both IPC handlers and RemoteServer take (there is no separate interface)
- **PluginInstaller** (`src/main/plugin-installer.ts`) — Installs Claude Code plugins to `~/.claude/plugins/marketplaces/youcoded/plugins/<name>/` and wires them into all four Claude Code registries via `ClaudeCodeRegistry`. Source types: git clone (url), copy from cache (local), sparse checkout (git-subdir)
- **ClaudeCodeRegistry** (`src/main/claude-code-registry.ts`) — Writes the four on-disk registries that Claude Code v2.1+ requires to recognize a plugin: `settings.json` (`enabledPlugins["id@youcoded"]: true`), `installed_plugins.json` (v2 entry with absolute `installPath`), `known_marketplaces.json` (marketplace source), and `marketplaces/youcoded/.claude-plugin/marketplace.json` (plugin manifest list). Without entries in all four, `/reload-plugins` silently reports 0 new plugins and the plugin is invisible to the CLI
- **SkillConfigStore** (`src/main/skill-config-store.ts`) — Reads/writes `~/.claude/youcoded-skills.json`: favorites, chips, overrides, private prompt skills, and marketplace-installed plugin tracking
- **CommandProvider** (`src/main/command-provider.ts`) — Merges slash commands from three sources for the CommandDrawer search/browse: YouCoded-handled (dispatcher-backed list in `src/main/youcoded-commands.ts`), filesystem-scanned (user/project/plugin commands via `src/main/command-scanner.ts`), and Claude Code built-ins (hand-maintained list in `src/main/cc-builtin-commands.ts`). Exposed to the renderer via `window.claude.commands.list()`. Cache invalidated on plugin install/uninstall.
- **BundledPlugins** (`src/shared/bundled-plugins.ts`) — Hardcoded list of plugins auto-installed on every launch (currently `wecoded-themes-plugin`, `wecoded-marketplace-publisher`, `wecoded-pages-plugin` and `youcoded-chatsearch`). Uninstall is blocked at the UI layer (SkillCard / MarketplaceDetailOverlay) AND the IPC layer (skills:uninstall) so users cannot accidentally remove the plugins that power the bundled `/theme-builder` and marketplace-publisher flows. The Android app runs this same backend (2026-10-14), so there is no second list. Each is installed only from the wecoded-marketplace commit pinned in `src/shared/bundled-plugin-pins.ts` (generated by `scripts/refresh-bundled-plugin-pins.mjs` at every release; logic in `src/main/bundled-plugin-sync.ts`), so a plugin changes only with an app update.
- **AnnouncementService** (`src/main/announcement-service.ts`) — Fetches `announcements.txt` from the youcoded repo (raw.githubusercontent.com) every 1h and writes `~/.claude/.announcement-cache.json`. Both fetch-time and render-time expiry filters apply. The toolkit's statusline reads the cache file but no longer owns the fetch.
- **SettingsPanel** (`src/renderer/components/SettingsPanel.tsx`) — Settings UI for remote access config, appearance popup (theme + font)
- **ThemeProvider** (`src/renderer/state/theme-context.tsx`) — Appearance state: active theme, cycle list, font family, reducedEffects, showTimestamps, showTurnMetadata. Persists to `~/.claude/youcoded-appearance.json` (source of truth; localStorage is a mirror for the anti-flash read — see Theming → Persistence), applies `data-theme` attribute on `<html>`, swaps highlight.js stylesheet, sets font CSS variables. See `docs/theme-spec.md` for details
- **Buddy hosting** is three separate windows (mascot, chat, bar — `BuddyWindowManager`, `src/main/buddy-window-manager.ts`) on every platform. A second one-window "overlay" strategy for Linux Wayland was built dormant and deleted 2026-09-16; on Wayland the three windows are moved by the KWin helper (`src/main/kwin-helper.ts`).

## Chat View Data Flow

The Chat View timeline is built from four event sources:

1. **TranscriptWatcher** (primary) — `transcript:event` IPC → `TRANSCRIPT_*` reducer actions. Provides user messages, assistant text, tool calls, tool results, turn completion. Intermediate assistant messages (text between tool calls) appear as chat bubbles in real-time. Also emits `assistant-thinking` heartbeats for extended-thinking models (dispatched as `TRANSCRIPT_THINKING_HEARTBEAT`).
2. **HookRelay** (permissions only) — `hook:event` IPC → `PERMISSION_REQUEST`/`PERMISSION_EXPIRED` reducer actions. Transitions tool cards to approval state with Yes/No buttons.
3. **InputBar** (optimistic) — `USER_PROMPT` reducer action dispatched immediately when user sends a message, before the transcript watcher catches up. Dedup uses a `pending` flag on user timeline entries: `USER_PROMPT` appends with `pending: true`, and `TRANSCRIPT_USER_MESSAGE` finds the oldest matching pending entry, clears the flag and moves it to where the transcript recorded it (if no pending match exists, a new `pending: false` entry is appended). Pending bubbles always stay the timeline's tail — every other append goes above them (`appendAbovePending`) — so the sending device and every watching device show the same order (pinned by `tests/chat-state.test.ts`). This replaces the prior last-10-entries content match, which silently dropped legitimate rapid-fire duplicates. See `docs/PITFALLS.md → Chat Reducer` and `docs/chat-reducer.md` (the pending-flag section).
4. **PTY classifier** — the shared backend on desktop and standalone Android (`src/main/session-screens.ts`) samples each Claude Code terminal every 1s while thinking with no running tool/open ask. It runs shared `StuckTracker` / `classifyBuffer` and publishes changed PTY attention as numbered `session:live` events. `useAttentionClassifier` is a fallback requiring terminal-screen access and no session record; it is inactive on both current runtimes (`capabilities.sessionRecord: true`). Public `AttentionState` has five states: `'ok' | 'stuck' | 'session-died' | 'error' | 'stalled'`. PTY classification drives Claude Code's `'stuck'`; native `TRANSCRIPT_THINKING_HEARTBEAT` also writes `'stuck'` for a stall warning and `'stalled'` for a parked, still-alive turn. `NATIVE_SESSION_ERROR` writes `'error'`; `SESSION_PROCESS_EXITED` writes `'session-died'` for mid-turn/nonzero exits. `ATTENTION_STATE_CHANGED` applies changed readings; resumed progress clears the corresponding warning. `ChatView` draws the thinking indicator or attention banner from that state.

**Permission race:** The hook relay is faster than the file watcher. If `PERMISSION_REQUEST` arrives before `TRANSCRIPT_TOOL_USE`, the reducer creates a synthetic tool entry from the permission payload. See spec for details.

## Node.js vs Browser Boundary

`src/main/` runs in Node.js. `src/renderer/` runs in a browser sandbox (via Vite).

- **Never use `process.env`** in renderer code — it doesn't exist in the browser. Use `import.meta.env` with `VITE_` prefixed vars if you need build-time env injection, but note the tsconfig uses `module: "commonjs"` so `import.meta` will fail `tsc`. Prefer constants or IPC for config the renderer needs.
- **Never use `require()`** in renderer code — use ES `import` only.
- **`node-pty`** cannot load in Electron's main process (ABI mismatch). It runs in a separate `node` child process via `pty-worker.js`. The worker's `case 'input'` handler implements Windows-ConPTY-aware submit logic — passthrough for non-CR writes, atomic single-write when `body + \r` ≤ 56 bytes (`SAFE_ATOMIC_LEN`, with an 8-byte margin under the empirically-measured 64-byte ConPTY paste threshold), and **echo-driven submit** for longer text (chunk the body in ≤56-byte pieces, wait for CC's stdout echo, then write a bare `\r`). See `docs/PITFALLS.md` → "PTY Writes" before changing how input is written. The Android app runs this same worker (2026-10-14).
- **Preload** is sandboxed — no `require()` of app modules, no relative imports. IPC channel names are inlined as string literals. Electron's polyfilled `process` IS available (including `process.env` — verified empirically 2026-07-10 against the built preload in a sandboxed window). `window.claude.native.supported` is `true` by default (enabled 2026-07-16); `YOUCODED_NATIVE=0` is the kill switch.

## Dev Commands

- `npm run dev` — Start in development mode (hot reload)
- `npm test` — Run tests
- `npm run build` — Build distributable
- `npm run typecheck` — Type-checks `src/` and `tests/` with tsgo (TypeScript 7's native compiler), ~3s for both. The build still compiles with `tsc` (TypeScript 6); `tsconfig.json` uses `"bundler"` resolution because TypeScript 7 removed `"node"`.
- `npm run lint` — oxlint (replaced ESLint 2026-09-14, same rules, <1s). A **bug** gate, not a style gate: it carries only rules that catch real defects (conditional React hooks, floating promises in the main process, impossible comparisons), because tsc + vitest + knip were all green while exactly those classes shipped. Every enabled rule is at zero on the tree, so a failure means a NEW defect. The rules that are measured-but-not-yet-enabled — and what each would cost to adopt — are listed at the bottom of `desktop/.oxlintrc.json`; drive one to zero in the same commit that enables it.
- `npm run lint:design` — the design-system check (`@shadcn/lint` through oxlint, config `desktop/.oxlintrc.design.json`): raw palette colors, arbitrary values like `text-[12.5px]`, restyled `components/ui/` primitives, class names Tailwind can't generate. **Report-only** (warnings, exit 0) until each rule's count reaches zero; its messages name the color, size or primitive to use instead. When editing renderer UI, run it on the files you touched and don't add new warnings.
- `npm run knip` — Dead-code check. **This is the authority on "is X still used?" — do not answer that from a `grep`** (see the workspace `CLAUDE.md` → "Never assert a negative from a single search"). Config + the rationale for every ignore lives in `desktop/knip.jsonc`; it runs as its own step in `desktop-ci.yml`. It gates only on the categories that are clean today (`files`, `unresolved`, `duplicates`, `dependencies`) and reports the rest as warnings, so a green run does NOT mean zero findings — read the output.

### How tests are written here

Fewer, larger tests that use a feature the way a person does: render the real screen (or call the real entry point), click/type/send, then assert what happened — not how it is built. Each test file belongs to one feature (`tests/<Feature>.test.tsx`), never one file per bug or task; a bug fix adds a case to its feature's file. Shared rigs (fake backend, fake phone, render helpers) live in `tests/helpers/`, not copied per file.

Never pin wording or looks: no exact sentences, regex phrases, `toContain` on shown text, CSS classes or colour/spacing values. Find elements by role, label or test id and check the outcome; Destin judges copy and appearance on screenshots. `tests/no-sentence-pins.test.ts` fails on all of these (text the test supplies itself is allowed). Wait on a signal (`vi.waitFor`, an event, fake timers), never a fixed sleep (`tests/test-waits.test.ts`). Rule and reasons: workspace `.claude/rules/test-suite-hygiene.md`.

**Break the code on purpose (`scripts/mutation-check.mjs`).** To prove a new or merged test still catches what the old ones did, run from `desktop/`: `node scripts/mutation-check.mjs --src src/main/foo.ts --tests tests/foo.test.ts [--versus <old tests>] [--count 20] [--seed 1] [--lines 40-200]`. It applies small random breaks (flipped comparisons, negated conditions, dropped returns/statements) to the source one at a time, runs the tests, and lists each as CAUGHT or MISSED; `--versus` runs a second test set on the same breaks and lists what only one set caught. `--list` shows candidate breaks without running tests. It restores the source file always; run it only in a worktree. A MISSED break is a question, not a verdict: some change nothing a user could see.

### `allowScripts` in package.json

npm 12 (Node 26+) blocks dependency install scripts by default; CI is on Node 22 (npm 10) and never sees this. Without an entry, `npm ci` "succeeds" but leaves `node_modules/electron/` with **no binary inside**, and the failure surfaces much later as `Electron failed to install correctly` when `run-dev.sh` launches. Every fresh checkout and every new worktree hit it.

Only `electron` is approved — its postinstall downloads the ~100 MB runtime, so nothing works without it. `node-pty`, `koffi`, and `electron-winstaller` are explicitly **denied**: the first two ship per-platform prebuilts (`node-pty/prebuilds/linux-x64/pty.node` is present with scripts blocked), and the third only packages Windows installers, which happens in CI. Denying rather than leaving them unlisted keeps `npm ci` warning-free, so a *new* blocked package is visible instead of buried.

Entries are deliberately **unpinned** (`"electron": true`, not `"electron@<version>"`). npm's default pins to a version, which would silently re-block on the next Electron bump and reproduce the same cryptic launch failure. Re-approve with `npm install-scripts approve <pkg> --no-allow-scripts-pin`.

## Remote Access

YouCoded includes a built-in remote access server that serves the UI to any web browser.

- **Config:** `~/.claude/youcoded-remote.json` — enabled flag, port, password hash
- **Set password:** use the settings UI (new passwords must be at least 8 characters)
- **Access:** Tailscale is required. The server refuses to start without a connected Tailscale and listens only on the tailnet address (`remote-server.ts` `startOnce`), so LAN addresses do not work. Open `http://<tailnet-ip>:<port>` (default 9900) from a device on the same tailnet.
- **Security:** Password auth over a Tailscale-only listener. **Privacy note:** Remote access transmits full conversation content (transcript events) over WebSocket. The HTTP connection itself is not TLS; privacy comes from Tailscale's WireGuard tunnel, which is why there is no fallback to a plain network listener.
- **Key files:** `src/main/remote-server.ts`, `src/main/remote-config.ts`, `src/renderer/remote-shim.ts`
- **The remote UI is the same React app** — `remote-shim.ts` replaces Electron IPC with WebSocket. No React components are changed.

## Multiplayer Games — the arcade

Four games in the side pane (spec archived at
`youcoded-dev/docs/archive/specs/2026-08-30-games-arcade-design.md`, shipped
2026-08-31): **Connect 4** and **chess** are versus over the network; **Flappy**
and **2048** are solo and never touch the network to be playable.

- **Adding a game is a renderer-only change.** Register it in
  `src/renderer/components/game/game-registry.ts`; the shell, the IPC surface and
  the Worker learn nothing new. Scores cross every boundary as RAW NUMBERS —
  "31 pipes" and "12,480" are the registry's words. Guarded by
  `tests/arcade-authority.test.ts` and the `arcade-*` ast-grep rules
  (`scripts/ast-grep/rules/` in the workspace).
- **Game rooms live in the marketplace Worker** (moved 2026-11-01 — hosted
  PartyKit shut down 2026-10-23 and deleted its projects; `desktop/partykit/` is
  gone). `wecoded-marketplace/worker/src/games/relay-room.ts` holds `ConnectFourRoom`
  and `ChessRoom` (Durable Objects built with the `partyserver` package). Both are
  **relays that know no rules**; each client re-validates every incoming move
  (chess.js lives in the renderer). They are the ONLY parties any client connects to
  (`party: 'connectfour'` / `party: 'chess'`).
  - URL: `wss://api.youcoded.ai/parties/<connectfour|chess>/<room>?ticket=…` — a one-time pass from
    `POST /games/ticket` (signed in), fetched per connection through `arcade:room-ticket`; the room names the
    player from the pass and closes itself after 6 hours or 30 idle minutes (2026-11-09)
    (`party-client.ts` `PARTYKIT_HOST`, overridable with `VITE_PARTYKIT_HOST`;
    partysocket's default `/parties/` prefix matches the Worker). The party name
    comes from the Worker binding name (`CONNECTFOUR` → `connectfour`) — renaming a
    binding breaks every client.
  - A plain GET to a room answers 404 "Not implemented" (websocket-only);
    `test-engine/services-watch.mjs` treats exactly that as healthy.
  - Deploy: automatic with the Worker (marketplace repo master). **Builds older
    than this change still point at the dead `youcoded-games.itsdestin.partykit.dev`
    host — online matches stay broken there until the user updates.**
- **Presence, challenges and head-to-head:** `src/renderer/hooks/usePresence.ts`
  against the Worker's `presence-room.ts` DO. (`usePartyLobby.ts` is deleted.)
  A match becomes a permanent record only when BOTH players report and agree —
  the client never asserts a result alone.
- **Client hooks:** `usePartyGame.ts` (Connect 4), `useChessGame.ts` (chess),
  `useMatchReport.ts` (sends this client's half of a result).
- **Scores and records:** the marketplace Worker, not PartyKit storage — D1
  tables from `worker/migrations/0007_games.sql`, reached over `arcade:*` IPC
  (`src/main/arcade-handlers.ts`, five surfaces). Solo bests also persist locally
  (`components/game/local-best.ts`) so playing signed-out or offline still counts.
- **State:** `src/renderer/state/game-types.ts` / `game-reducer.ts`. `state.play`
  is the open game's OWN state and is opaque to the shell — only that game's board
  may narrow it. `matchIdOf()` lives in game-types because BOTH ends of the record
  round trip need the identical string.
- **Identity:** the account display name (accounts, spec §3) — NOT the GitHub
  username. Display names are not unique, so records are keyed by account id.
- **Favorites:** `~/.claude/youcoded-favorites.json` via `favorites:get`/`:set`.

## Theming & Appearance

The app uses a semantic CSS token system for theming. All colors are CSS custom properties toggled by `data-theme` on `<html>`.

- **Built-in themes:** YouCoded and YouCoded Night (the default for new installs, `shared/theme-default.ts`), Light, Dark, Midnight, Crème — one JSON each in `src/renderer/themes/builtin/`, listed in `BUILTIN_THEMES` (`theme-context.tsx`). The Library and Marketplace list them beside downloaded themes (`marketplace-context.tsx`, `isBuiltin`).
- **Tokens:** `bg-canvas`, `bg-panel`, `bg-inset`, `bg-well`, `bg-accent`, `text-fg`, `text-fg-2`, `text-fg-dim`, `text-fg-muted`, `text-fg-faint`, `text-on-accent`, `border-edge`, `border-edge-dim`
- **Adding a built-in theme:** its JSON in `themes/builtin/`, an entry in `BUILTIN_THEMES`, a preview in `themes/builtin/previews.ts`, a first-paint `[data-theme="<slug>"]` block in `globals.css` matching its tokens (`theme-builtin-sources.test.ts`), and its slug in `DEFAULT_THEME_FAVORITES` (`main/skill-config-store.ts`) — existing installs get it starred once; `tests/skill-config-store.test.ts` fails if the slug is missing.
- **Font (chat):** User-selectable via `queryLocalFonts()` API. Applied via `--font-sans`/`--font-mono` CSS variables. Only affects the chat UI.
- **Font (terminal):** Hardcoded to Cascadia Code (`'Cascadia Code', 'Cascadia Mono', Consolas, monospace`). User font selection does not apply to xterm — proportional fonts break the character cell grid.
- **Persistence:** the source of truth is `~/.claude/youcoded-appearance.json` (`appearance:get`/`appearance:set` in `ipc-handlers.ts`; `persistAppearance()` in `theme-context.tsx`) — active theme slug, theme cycle, `lookOverrides` (the user's GLOBAL layout / glass / bubble / roundness choices laid over every theme; a chosen layout also brings its matching message box — `themes/look-overrides.ts`; absent field = the theme's own; the old per-theme `glassOverrides` were retired 2026-09-24 and are no longer read), display toggles. `localStorage` keys (`youcoded-theme`, …) are only a mirror for the pre-React anti-flash read. Community and user themes live at `~/.claude/wecoded-themes/<slug>/manifest.json` with assets beside it. Anything outside the app that must follow the applied theme reads the JSON file, not localStorage.
- **Status bar pill:** Cycles through user-configured subset of themes (configurable in appearance popup)
- **highlight.js:** Dynamically swaps between `github-dark.css` and `github.css` via inline `?inline` CSS imports managed in ThemeProvider
- **xterm.js:** Reads `--canvas` and `--fg` CSS variables for terminal colors, syncs reactively on theme change. Every terminal gets the WebGL renderer, within a per-window pool of 16 layers (the browser's limit per page, `components/terminal-webgl.ts`): at 16 chats or fewer nothing changes; past that, a terminal being shown takes the layer of the hidden terminal shown least recently, which falls back to idle DOM drawing and keeps its xterm and buffer. When a wallpaper, gradient, or glassmorphism background is active, the terminal container uses `opacity: 0.88` to let the background peek through (xterm itself stays opaque — WebGL requires it).
- **Anti-FOUC:** Theme + font applied before React mounts in `index.tsx`

**Key rule:** Status colors (green, red, amber, blue, orange) are theme-independent and stay hardcoded. Only surface/text/border colors use semantic tokens.

## Keyboard Shortcuts

The desktop app uses a layered keyboard system. The text input auto-focuses when any printable character is typed, and auto-unfocuses after 0.75s of idle so global shortcuts become available. (Auto-unfocus is skipped wherever an on-screen keyboard may be up, because blur dismisses it: on Android and coarse-primary-pointer devices entirely, and on touchscreen laptops whenever the box was last reached by a finger or pen tap. A touchpad/mouse click or typing on a physical keyboard turns it back on.)

| Shortcut | Context | Action |
|----------|---------|--------|
| **Shift (hold)** | Not typing | Opens session switcher dropdown |
| **Shift + Arrow Up/Down** | Shift held, dropdown open | Navigate between sessions |
| **Shift (release)** | Dropdown open | Switch to highlighted session |
| **Arrow Up/Down** | Not typing | Scroll chat view (accelerates with held press) |
| **Ctrl+`** | Any | Toggle between chat and terminal view |
| **Shift+Tab** | Any | Cycle permission mode (normal → auto-accept → plan → auto* → bypass*). `auto` only on Opus 4.7 1M; `bypass` only when session was started with `skipPermissions: true`. |
| **Shift+Enter** | Text input focused | Insert newline |
| **Enter** | Text input focused | Send message |
| **/** | Text input focused | Open skill/command drawer |
| **Escape** | Drawer/modal open | Close the topmost drawer/modal |
| **Escape** | Chat view focused, no overlay open | Interrupt the active Claude session (sends `\x1b` to the PTY) |
| **Arrow Left/Right** | Permission prompt visible | Cycle between Yes/No/Always allow buttons |
| **Enter** | Permission/question/prompt card visible, no field focused | Press the highlighted button — it starts on **Yes**, never Always allow. Only cards in the chat on screen listen (`state/card-keys-context.ts`), and an Enter InputBar already sent as a message is ignored |

**Implementation:** Global shortcuts use capture-phase `window` event listeners so they work even when xterm has focus. The idle unfocus timer and auto-focus listener coordinate through `document.activeElement` without direct coupling between components. See `InputBar.tsx` (idle unfocus + auto-focus), `SessionStrip.tsx` (Shift-hold nav), and `ChatView.tsx` (arrow scroll).

## Specs

See `desktop/docs/` for living subsystem reference and the workspace's `docs/active/` and `docs/archive/` trees for design, plan, handoff, and investigation records. The cross-cutting `docs/PITFALLS.md` and rule files in `.claude/rules/` also live in the workspace scaffold.
