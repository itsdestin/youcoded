# Antigravity chats (`agy`): maintainer depth

The fourth session provider, `'antigravity'` (`desktop/src/shared/session-capabilities.ts` → `PROVIDER_CAPS`). The agent is
Google's Antigravity CLI; YouCoded draws it, the way it draws Claude Code. Desktop hosts only; a phone or visiting browser
drives a chat its computer hosts. Version coupling, the drift check and the known differences between versions:
`docs/agy-dependencies.md`. Code: `desktop/src/main/agy/` unless a path says otherwise.

## Shape

- **One `agy acp` process per chat.** `host.ts` (`AgyHost`) is one chat: start, resume, send, Stop, Compact, Clear. It talks
  ACP (JSON-RPC over stdio) through `acp-client.ts`; `acp-translator.ts` turns what agy says into the existing
  `TranscriptEvent`s (no new event types) plus *side updates* (title, mode, model, usage, command list, plan, asks).
  `manager.ts` (`AgyManager`) owns every host by session id and publishes into the app's existing paths. Built in
  `main/create-runtime.ts`.
- **Channels.** A chat rides the native chat channels in `main/ipc/native.ts` (send, interrupt = Stop, compact, clear, switch
  model; a mode change is `native:switch-model` with a `mode` field). The computer's sign-in and the plugin have their own,
  desktop-only channels in `main/ipc/antigravity.ts`. Side updates reach screens as `agy:side-update`
  (`renderer/state/agy-side-store.ts`, `agy-side-feed.ts`); a reloaded or second window gets the last ones replayed.
- **Process hygiene.** `buildAgyEnv` (`acp-client.ts`) passes the person's whole environment, as Claude Code sessions get it
  (`main/inherited-session-env.ts`), minus Google API keys and server overrides, so agy always runs on the subscription that
  signed in. agy runs in its own process group; `kill-tree.ts` ends it with its tool children, and `orphan-groups.ts` sweeps
  groups a crashed app left (5 s after launch).
- **Logs.** Every agy log line goes through `helpers.ts` `failureKind`: the kind of error, never agy's words, a path or a
  message (they could hold a sign-in link). Guard: `tests/agy-log-words.test.ts`.

## How a chat runs

1. `session:create` (`main/ipc-handlers.ts`) refuses until the first-use notice is accepted; `manager.whileOpening` checks again
   for every start and reopen.
2. The skills sync gets a short head start (below), YouCoded's tool servers are prepared (`app-tools.ts`), `agy acp` starts,
   `initialize` declares `elicitation` (forms), `session/new` carries the tool servers, then the chosen model, thinking level and
   mode are applied (`session/set_config_option`).
3. A message is `session/prompt`. A message sent while a reply runs is a second prompt that agy folds into the running turn. Its line is
   placed after the reply text that was arriving when it was sent (where agy's own record puts it), before the answer to it; if nothing was
   streaming (a command running, a card waiting) it goes in at once. Same order live, on disk and reopened (`host.ts` `heldSteers`; Destin
   2026-12-18). Meanwhile the screens show it in the waiting strip.
   A message refused (a card is waiting, Compact is running, signed out) stays in the box with its files; nothing re-sends itself.
4. Reopening: `session/resume`, else `session/load` (its replay is dropped; the chat already shows the history), else a new
   conversation seeded from YouCoded's own copy (`reseed.ts`, newest turns first, with a "context restored" note). A folder that
   no longer exists says so instead of "couldn't start". A process that died is revived the same way at the next message.

## First-use notice

Before the first Antigravity chat on a computer: chats go to Google under Google's terms, where people working for Google may read
them; Google's advice not to share anything confidential; and YouCoded adds a small plugin. Words: `shared/agy-notice.ts` (check Google's terms before changing them).
Shown by `renderer/components/AgyNoticeDialog.tsx` via `renderer/state/agy-notice.ts` from every start path (new chat, setup page,
Create a page / Build a theme / Ask Your Assistant forms, buddy, Resume). The answer rides on `session:create`; a phone may accept
it. Remembered in `~/.youcoded/agy-reporter.json` (`accepted`). The same words stay in the chat's info, the Settings card's (i) and Settings > About ("Antigravity chats", where Antigravity is set up).
Known: opening the model list (one probe, below) and signing in from Settings can start agy before the notice; neither sends chat text.

## Sign-in

`account.ts`: Antigravity keeps **one sign-in per computer, in the system keychain**. YouCoded never sees a token. Sign in with
Google runs agy's own ACP `authenticate` (`oauth-personal`) in a short-lived `agy acp` of its own, so closing a chat never ends it
and two chats share one browser page; agy opens the browser on the computer, YouCoded learns only "done" or "not done" (10 min
backstop). Sign out is ACP `logout`. An agy answer of JSON-RPC `-32000` (only that) means signed out: the chat shows the sign-in
card (`renderer/components/SignInNotices.tsx`, `renderer/state/agy-sign-in-retry.ts`) and the message stays in the box. "Not installed"
is told apart and offers Install Antigravity (below). What the app last saw is kept in `~/.youcoded/agy-last-state.json` so setup
(`main/first-run.ts`) can let an Antigravity-only person in without starting agy. Settings card:
`renderer/components/AntigravityBlock.tsx`.
**Test copies cannot change the sign-in** (`accountLocked`): the keychain is the computer's, so a dev window would sign the
owner's real one in or out. `scripts/run-dev.sh --with antigravity` (workspace) is the only way to allow it.

## Installing, and finding the program

`install.ts`. **Found** on the app's PATH, else in Google's install folder (`~/.local/bin/agy`; Windows `%LOCALAPPDATA%\agy\bin\agy.exe`),
so an install made while the app is open, or a Windows install whose PATH change only a restart would bring, is found at once
(`manager.resolveAgy`, used by chats, sign-in, limits, skills and the plugin alike). Never another name: Google's editor installs an
`antigravity` launcher that is not the CLI. **Installed on Linux, macOS and Windows** (`inAppInstallHere`; each proved on a real GitHub runner,
`agy-dependencies.md` → the real-runner check): Google's own `install.sh`, downloaded whole over HTTPS, then run by bash (Windows:
`install.ps1` through PowerShell); no admin rights; its own `agy install` adds the folder to shell profiles / the user PATH. Offered as
"Log in with Google Antigravity" on the welcome screen (it installs, then the sign-in follows), as Install Antigravity on
the Settings card and a chat that could not start (`hooks/useAgyInstall.ts`, IPC `antigravity:install`, desktop only;
`AgyAccountStatus.installHere` says where). **The first-use notice comes first** wherever install starts (`installWithAgyNotice`; main
refuses with `notice: 'required'` until it is accepted, and remembers the answer). A failure shows the installer's own failure sentence.
One run at a time; at the time limit (5 min) or quit the whole process group is ended before Try again can start another. Refused in
test copies (`accountLocked`). Not found: an install into a custom `--dir` that is not on the app's PATH.

## Modes and Always allow

- **Modes are agy's own** (Default, Accept edits, Auto, Plan; whatever it reports), read by `config-options.ts`, set with
  `session/set_config_option`, cycled by the status bar chip and Shift+Tab (`renderer/hooks/useAgyModeCycle.tsx`,
  `renderer/state/agy-mode.ts`). A mode that skips every question is filtered out (no switch for
  `--dangerously-skip-permissions`). Auto shows its first-time warning (`agy-auto` in `first-time-warnings.ts`). The mode is saved
  in the chat's header and put back after resume, Clear, a crash, a new sign-in. No agy mode ever reaches native `permissionMode`.
  A mode chosen while a reply runs counts from the next message (agy 1.6.0, `v160-auto-midturn`): the host sends `mode-later` and the chip
  reads "<Mode> starts with your next message" until that reply ends (`StatusBar.tsx`; awaiting Destin's approval).
- **Approvals** (`session/request_permission`): `permissions.ts` turns each into the same PermissionRequest the native broker
  publishes, so `ToolCard.tsx` draws it unchanged; agy's own option words are shown. Arguments a card has no place for are listed
  ("Also sent", `tool-shapes.ts`); the ones agy is known to send are said in words instead: `BypassSandbox` "Runs outside Antigravity's
  sandbox", `Overwrite` "Replaces the file if it exists", `Append` "Adds to the end of the file", a search's `domain` "Only on <site>"
  (`AgyAskDetails.tsx`), and `read_file`'s `StartLine`/`EndLine` become the Read card's own range ("lines 1-300", `acp-translator.ts`).
- **Always allow** is YouCoded's, not agy's. `grants.ts` offers it only for an ask it understands completely (a closed list of
  arguments per tool; an unknown one, `BypassSandbox`, a bare shell or interpreter, or a command that could touch agy's own
  settings folders, `settings-words.ts`, always gets a card). Matching is the native engine's. Saved answers live in
  `~/.youcoded/permissions.json` under `antigravity:<fingerprint>:<folder>` (`shared/agy-rule-scope.ts`), so they never approve a
  native chat in the same folder; they are read afresh on every ask, so a revoke in Settings → Permissions counts at once. The
  shared floors (secret files, protected folders, risky commands) always ask. YouCoded's own tools are judged by Claude Code's
  rules (`app-tools.ts`), never by a saved answer. A sub-agent's card offers no Always allow; a main-chat answer still covers it.
- **Questions:** `questions.ts` reads `elicitation/create` into the existing question card; answers go back as accept / decline /
  cancel. Stop, close, crash and restart settle an open one.
- **Plan mode:** agy writes `implementation_plan.md` and waits for a reply in words; `plan-file.ts` shows it in the existing Plan box
  with no approve buttons (those press keys in Claude Code's menu).

## The reporter plugin (Antigravity hooks)

ACP is silent about sub-agents' own steps and web search results. `reporter-plugin.ts` installs `youcoded-reporter` with
`agy plugin install`; its hooks report to `report-channel.ts`.
- **Only `PostToolUse` and `Stop`; never `PreToolUse`.** A hook that runs after a tool cannot refuse, change or delay it (agy before
  1.5.30 read our `{}` as a refusal). The script always prints `{}`, exits 0, has a 3 s limit, runs in the background on
  macOS/Linux, and exits at once outside a YouCoded chat (no `YC_AGY_REPORT_SOCKET`). It runs on the app's own program as Node.
- **Private channel:** one local socket for the app, one secret per `agy` process, so no other program or chat can report into a chat.
  Reports may be late, doubled or missing; they only add detail and never override what ACP drew.
- **Installed** after the notice is accepted, at the next chat start; only on agy ≥ 1.5.30. An older agy is first asked to update itself
  (`agy update`, once per app run, only when its own `--help` lists it, never when `AGY_CLI_DISABLE_AUTO_UPDATE` is set) and checked again;
  still older, it has it switched off and Settings says it needs updating (`oldAntigravity`), with Google's updater help page (its installer stops at "already installed", so the install page cannot update it) and, when `AGY_CLI_DISABLE_AUTO_UPDATE` is set, words naming that switch (`updatesOff`);
  on Windows too (`INSTALL_ON_WINDOWS`, Destin 2026-12-19): there the hook holds each tool call about 60-120 ms while the runtime
  starts (macOS/Linux: a few ms), measured on GitHub's runner, which also installs it into a real agy (`agy-dependencies.md`); replaced when `REPORTER_VERSION` rises (raise it with any change to its
  files); a copy the person removed or switched off is left alone. Settings card: one header button (Remove plugin / Add plugin / Switch plugin on), its explanation in the card's (i) and in Remove's question (`renderer/components/AgyPluginRow.tsx`).
- **Without it** everything works; sub-agent cards say their steps are not shown, and search cards show ACP's text only.
- The app's Claude Code hooks (`desktop/hook-scripts/`, the hook relay) take no part in Antigravity chats.

## Sub-agents

`invoke_subagent` draws as one sub-agent card (`tool-shapes.ts`); `subagents.ts` joins ACP (always there) and the plugin's reports
(`rootConversationId`, `conversationId`, the child id the call returns). A sub-agent's approval (its `toolCallId` starts with the
child id) shows at the bottom of the chat as "<name> wants to"; the card itself says to answer there. Endings: a report, else the
turn's end; "Not run: you said No." when refused. agy 1.6.0 fails an approval nobody answers within 60 s and closes the card.
Stop, process end, close, Clear and the Compact limit end running sub-agents.

## Compact and Clear

- **Compact** sends agy its own `/compact [focus]` as a prompt (no user bubble); the existing compacting card and its done marker
  follow that turn. An empty conversation is never compacted (the model would answer it as a question). Limit `COMPACT_LIMIT_MS`
  (10 min), then the turn is cancelled. Automatic compaction: no marker, because agy sends no signal (never observed; the context is
  about a million tokens).
- **Clear**: agy has no such command, so the chat gets a new agy conversation in a new process; YouCoded's chat id and file stay,
  the cleared line marks the break, the mode is kept, sub-agent tracking starts empty. A Clear that fails changes nothing.

## Stop

Stop is ACP `session/cancel` (`stopVia: 'acp-cancel'`); open approvals and questions are answered "cancelled". If agy has not ended
the turn after `CANCEL_WAIT_MS` (10 s), `host.cancelTurn` ends it as stopped and replaces the process; the next message resumes
the same conversation. On every screen the Stop button stays marked until the turn ends; after 20 s a "couldn't confirm" notice may
show (`renderer/state/phone-actions.ts`). Compact's limit uses the same fallback.

## Storage, and what syncs

- YouCoded's own copy, the source of truth for display, search and Resume: `~/.youcoded/antigravity-sessions/<slug>/<id>.jsonl`
  (`store.ts`). The file is ADD-ONLY: line 1 is written once; a new title, model, thinking level or mode is an `agy-set` line, a refused
  message an `agy-ignore` line, a Clear a `context-clear` event (`lane-file.ts` is how every reader applies them). agy's own conversation id
  is per device, in `~/.youcoded/antigravity-ids/<id>.json`, never written to the file. An older app's file keeps its line 1 (and the id on
  it) untouched: rewriting a file that is being appended to can lose messages. When an older app has rewritten line 1, line 1 wins over
  earlier `agy-set` lines and over this device's record (`olderLine1`). An id on line 1 counts
  only on the device that made the chat (its record says `made`; older chats are recorded once, before the Mesh starts); anywhere else a
  new conversation starts from the saved copy. agy's private store is never read.
- **With the Mesh on, these files sync like the assistant's chats** (chat kind `antigravity`, `shared/mesh-chat-kind.ts`): listed, watched and
  typed into from another device. They move and can be continued elsewhere. The target must have agy
  installed, signed in and its notice accepted (`mesh-move-host.ts`), and the project (agy cannot talk without files). Only our copy travels:
  a new agy conversation is told it (`reseed.ts`, the newest 200,000 characters plus the first request). A device reopens its old
  agy conversation only if no turn was added elsewhere (`store.readHeader`).
- **The old GitHub sync and the backups never carry them** (`syncsTranscript: false`): no copy at turn end, no flush, no sweep, no materialize. Nothing about the chat leaves the
  computer through sync: its record (folder, tags, note) in `~/YouCoded/Personal/Conversations/antigravity/`, its name in
  `ConversationNames/antigravity/` and any `Handoffs/antigravity/` are kept out of the Personal space's git and out of the daily cloud backup
  (`sync-spaces/guards.ts` `PERSONAL_KEPT_HERE`, `daily-backup.ts` `backupExcludes`). Files an earlier build already sent are taken out of the
  sync copy at the next sync (`git-transport.ts` `stageAll`, `git rm --cached`: off the index, never off the disk); a change to one from a
  computer still on such a build stays out too, and this computer's copy keeps its bytes. Destin (2026-12-18): not even the name travels.
  Known: a computer still on a build from before this change, receiving the removal, loses its own copies of those files (only test builds of
  this branch ever sent them). Why: reopening on another computer used the first computer's folder path and failed with a false
  "couldn't start"; a new chat takes no hold, so two computers could write one chat and the larger file would silently win; a
  refused message could come back. Destin (2026-12-16): v1 ships before chats move between devices (Mesh).

## Skills sync

`skills-sync.ts`: an Antigravity chat has the skills the person's Claude Code has enabled. It uses Google's importer, `agy plugin
import claude`; plugins with only a root `plugin.json` (the YouCoded marketplace layout) are copied to a scratch folder
(`~/.youcoded/agy-import-staging/`, `skills-staging.ts`, size-capped) and imported from there; `agy plugin uninstall` removes only
entries agy records as imported from Claude Code that are no longer enabled (YouCoded's reporter is never touched). Runs only once
an Antigravity chat has started (state: `~/.youcoded/agy-plugin-import.json`), before each chat (bounded wait) and after skill
changes; a failed fingerprint waits 10 min. It reads `~/.gemini/config/import_manifest.json`, the one file under `~/.gemini`
YouCoded reads.

## Tools, pictures, models, limits

- **YouCoded's tools** (links, Pages, Browser, doc comments) go to agy as tool servers. agy keeps a server's settings in plain text in
  its saved chat, so it is given only the path of a private file holding them (`tool-files.ts`, in `$XDG_RUNTIME_DIR` or the temp
  folder, removed at close). Our servers get a per-install random name ending (`mcp-calls.ts`) so a server of the person's named
  `youcoded` is never mistaken for ours.
- **Pictures** go as ACP image blocks, other files as resource links (`attachments.ts`). agy's own housekeeping reads
  (`~/.gemini/antigravity-cli/`) are not drawn as the person's files (`own-files.ts`).
- **Models**: one picker row per model family, thinking levels from agy (`config-options.ts`, `catalog-rows.ts`). agy names its
  models only in a `session/new` answer, so the list is cached (`~/.youcoded/agy-models.json`, `model-cache.ts`) and probed at most
  once; a probe leaves one empty conversation in agy's history.
- **Plan limits**: `agy usage --json` (`usage.ts`), at most once a minute, shown in the status bar chips and the usage card.

## Terms limits (never cross)

- Never read, copy, log or store Antigravity's credentials; sign-in and sign-out only through agy's own ACP methods.
- Never modify, wrap, patch or proxy agy's program or its traffic to Google. YouCoded speaks ACP to the installed binary and uses
  its own commands (`plugin`, `usage`, `--version`) only; it never sets `CLOUD_CODE_URL` and strips API-key variables.
- Never read agy's private conversation store; hooks only report.
- Development: every real `agy` run uses a private HOME and must never create the real `~/.gemini`; the sign-in is still the
  computer's (keychain), so real runs spend the owner's quota (the rig stops at a limit; `docs/agy-dependencies.md`).

## Out of v1

Chats moving between devices (Mesh) and their sync; Android as host; rewind; swarm and workflow cards
(`swarm`, `run_workflow` never recorded); editing or cancelling a message agy already took; API-key and enterprise sign-in; a switch
for `--dangerously-skip-permissions`. Unrun: chats on Windows and macOS (the install and the plugin's hook ran on real runners; a signed-in chat did not), automatic compaction.

## Tests

Recordings of real agy (`desktop/tests/fixtures/agy/`) replay through the real client, host and translator
(`tests/helpers/agy-replay.ts`, `tests/agy-replay.test.ts`); a fake agy (`tests/helpers/fake-agy-acp.mjs`, `fake-agy-plugin.mjs`) drives
the rest. Every `tests/agy-*.test.ts(x)` and `tests/app-agy-*.test.tsx` belongs here. End-to-end against the real agy, no window:
`desktop/scripts/diag/agy-e2e/` (see `docs/agy-dependencies.md`). Screens: `node scripts/shoot/shoot.mjs --list | rg -i 'agy|antigravity'`.
