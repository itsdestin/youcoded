# Antigravity (`agy`) dependencies and the version-drift check

Where YouCoded couples to Google's Antigravity CLI, and what to run when it changes. Sibling of `cc-dependencies.md` (Claude Code),
`provider-dependencies.md` (cloud APIs and the AI SDK) and `engine-dependencies.md` (llama.cpp). How the integration works:
`antigravity.md`.

## Why this needs a routine

**agy updates itself, in the background, with no word to YouCoded.** Any command-line `agy` call (YouCoded's own `agy usage`,
`desktop/src/main/agy/usage.ts`, included) starts its updater at most once per 15 minutes; it replaces the program in place. A chat
already open keeps the program it started with; new chats and restarts get the new one. The switch `AGY_CLI_DISABLE_AUTO_UPDATE`
exists; YouCoded does not set it (people get Google's fixes). So users run a version nobody here tested, from day one. Nothing is
pinned: `acp-types.ts` is permissive, unknown updates, requests and tools are logged by type and drawn raw or refused, and an
approval is never granted for something not understood. The check below finds what changed before a person does.

## Current verified baseline

| Field | Value |
|---|---|
| agy recorded | **1.5.32** (2026-12-14..16) and **1.6.0** (2026-12-17, recordings `v160-*`) |
| ACP | `protocolVersion: 1`; `agentInfo.version` names the agy version in every recording's `initialize` answer |
| Reporter plugin needs | agy ≥ **1.5.30** (`reporter-plugin.ts` `OLDEST_AGY`) |
| Models | families in `session/new` → `configOptions` (`model`, `thought_level`, `mode`); composite ids in `models.availableModels` |
| Signed out | JSON-RPC error `-32000` on `session/new`, `resume`, `load` or `prompt` |

Update this table after each check.

## Touchpoints (what breaks, and where)

| agy behaviour relied on | Code | Symptom if it changes |
|---|---|---|
| `agy acp` speaks ACP v1 on stdio; `session/new`, `resume`, `load`, `prompt`, `cancel`, `set_config_option`, `authenticate` (`oauth-personal`), `logout` | `acp-client.ts`, `host.ts`, `account.ts` | chats fail to start, resume or stop; sign-in does nothing |
| `-32000` means signed out | `manager.ts`, `account.ts` | sign-in card never shows, or shows for other failures |
| `session/update` kinds (message, thought, tool_call, tool_call_update, usage, config, mode, commands, session info) | `acp-translator.ts` | missing text, cards or status chips; drift lines in the log |
| Tool names and arguments (`run_command` `CommandLine`, `write_file`, `edit_file` with `Edits`, `invoke_subagent`, `ask_question`, `update_steps`, `call_mcp_tool`…) | `tool-shapes.ts`, `grants.ts` (closed argument list per tool) | wrong card; an unknown argument turns off Always allow for that tool (safe) |
| `session/request_permission` options and `toolCallId` prefixes for sub-agents | `permissions.ts`, `subagents.ts` | approvals on the wrong card |
| `elicitation/create` form shapes | `questions.ts` | questions fall back to a declined reply plus a note |
| Command output wrapped "Command exited with code N" | `acp-translator.ts` | wrapper text shows, wrong failed state |
| Whole file before/after on edits | `changed-lines.ts` | wrong diffs and changed-line counts |
| `implementation_plan.md` + feedback in Plan mode | `plan-file.ts` | plan shows as an ordinary file card |
| `/compact` listed as a command; no auto-compaction signal | `host.ts` | Compact does nothing or is answered as a question |
| `agy usage --json` (groups, 5-hour and weekly windows, fraction left) | `usage.ts` | limit chips vanish or read wrong |
| `agy plugin install/list --json/enable/disable/uninstall`, `plugin import claude`, `~/.gemini/config/import_manifest.json` | `reporter-plugin.ts`, `skills-sync.ts` | plugin or skills not added, or not removed |
| Hook payload fields (`hookEventName`, `toolCall`, `result`, `conversationId`, `rootConversationId`, `fullyIdle`), hooks run through `sh -c` in the plugin folder | `reporter-plugin.ts` (the embedded script), `report-channel.ts` | sub-agent steps and search results stop showing |
| agy's data folder `~/.gemini/antigravity-cli/` | `own-files.ts` | its housekeeping reads show as the person's files |
| Google's installer `https://antigravity.google/cli/install.sh` / `install.ps1`, its folders `~/.local/bin/agy` and `%LOCALAPPDATA%\agy\bin\agy.exe`, its failure sentences (`Fatal:`, `Security Halt:`, `Write Error:`…) | `install.ts` | Install Antigravity fails, shows the wrong line, or installs where the app does not look ("not installed" after a good install) |
| `agy --help` lists `update`; `agy update` (answers "Update successful!…" / "already on the latest version"); `AGY_CLI_DISABLE_AUTO_UPDATE` | `reporter-plugin.ts` `currentVersion` | an agy older than 1.5.30 waits for its own background update; Settings says it needs updating |

| Environment names it reads (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `CLOUD_CODE_URL`…) | `acp-client.ts` `buildAgyEnv` | a stray key or server override changes the account in use |
| Its own sub-agent approval timeout (60 s on 1.6.0) | `acp-translator.ts`, `subagents.ts` | card stays open after agy gave up |

## The in-app install on every system: the real-runner check

`install.ts` `inAppInstallHere` allows Linux, macOS and Windows. That rests on `.github/workflows/agy-install-check.yml`, which runs
`desktop/tests/agy-install-real.test.ts` (YouCoded's own install code against Google's real installer; skipped unless
`AGY_REAL_INSTALL=1`) on GitHub's `windows-latest`, `macos-latest` (Apple silicon) and `ubuntu-latest`. It runs on pushes that touch the
install files and by hand (`workflow_dispatch`). Re-run it when Google changes its installer. What it proved on agy 1.6.1 (2026-12-19):
1. Installs with no restart: found in Google's folder while the test process's PATH lacks it. macOS: no quarantine flag (curl sets none;
   the script also clears it), program signed (TeamIdentifier `EQHXZ8M8AV`), `agy --version` runs. Windows runners run as an
   administrator, so "no admin prompt" rests on reading `install.ps1` (writes only under `%LOCALAPPDATA%`), not on the run.
2. A failure is a sentence: with the download server blocked in the hosts file, macOS/Linux give "Fatal: Could not connect to the release
   server…"; Windows gives "Fatal: Failed to download release manifest from <url>. Network or DNS issue?" (PowerShell wraps it over
   lines; `installerWords` joins them, pinned with the recorded output `tests/fixtures/agy/install-ps1-server-blocked.stderr.txt`).
3. The time limit ends every process the installer started (2-5 processes seen at the cut, none left), and a full install works after.
4. `agy install` appends `# Added by Antigravity CLI installer` + `export PATH="$HOME/.local/bin:$PATH"` to `.bashrc`, `.profile` and
   `.zshrc` (macOS/Linux), and "alias purging" removes an `alias agy=…` line, leaving other aliases. Windows: puts
   `%LOCALAPPDATA%\agy\bin` first on the user PATH (HKCU\Environment).
5. A second install: YouCoded runs nothing; Google's installer itself says "already installed" and exits 0.
6. The reporter plugin: YouCoded's own `AgyReporterPlugin` installs it into that fresh agy (`agy plugin install`, no sign-in needed), and the
   installed copy's hook, run from Antigravity's folder as `cmd.exe /d /s /c` (Windows) or `sh -c`, answers `{}` and its report lands.
   Windows holds the call about 60-120 ms while the runtime starts; macOS/Linux a few ms (`reporter-plugin.ts` `INSTALL_ON_WINDOWS`).
   Not observed: which shell Antigravity itself uses for hooks on Windows (no hook runs without a signed-in chat).

## The drift check: run on each new agy

Costs part of the account's Antigravity limit (round two on 1.6.0 used about 14% of one 5-hour window). Run it from an app copy
that is not the installed app, with `npm run build:main` done in `desktop/`.

1. **Which version.** `agy --version` (free). Compare with the baseline. Read agy's own change list if it has one.
2. **Replay the saved recordings against today's code** (free): `npx vitest run tests/agy-replay.test.ts`. This proves the app still
   handles what older versions sent; it does not exercise the new agy.
3. **Record the new agy** with the rig (`desktop/scripts/diag/agy-e2e/`, usage at the top of `run.mjs`): real backend, real `agy`, no
   window.
   ```
   node scripts/diag/agy-e2e/run.mjs --agy "$(command -v agy)" --home ~/.cache/youcoded-test-copies/agydrift/home \
     --out /tmp/agydrift coding questions files tools web subagents denySub slowSub stops steer compact modes outside killed lateScreen
   ```
   - The private HOME keeps chats, plugins and `~/.gemini` off the real home, but **not the sign-in**: agy keeps one per computer in
     the keychain, so the run uses the signed-in account. It never signs in or out.
   - The rig stops if the real `~/.gemini` exists (on a computer where the owner uses Antigravity, look before going on), and before a
     scenario when the 5-hour limit is at or below `--stop-at` (default 85% left).
   - Each scenario leaves `acp/*.jsonl` (the ACP conversation), `pushes.jsonl` (what a screen received), `chat.txt` (what it would
     draw) and `notes.json` in `<out>/<scenario>/`.
4. **Compare shapes** (free):
   ```
   node scripts/diag/agy-e2e/shapes.mjs tests/fixtures/agy/*.jsonl > /tmp/old.txt
   node scripts/diag/agy-e2e/shapes.mjs /tmp/agydrift/*/acp/*.jsonl > /tmp/new.txt
   diff /tmp/old.txt /tmp/new.txt
   ```
   Every `>` line is something the new version sent that no recording holds: a message, an update kind, a tool or an argument set, an
   error code, a `_meta` field. A `<` line may just be a scenario not run.
5. **Read the results** for each scenario: `chat.txt` reads right; `notes.json` has no surprises; the backend log has no
   "unknown"/drift line. In particular: an approval never ran before its answer; Stop ended the turn; the mode chip followed; Always
   allow was offered only where it was before.
6. **Keep what is new as fixtures.** For each recording that holds a `>` line:
   `node scripts/diag/agy-e2e/to-fixture.mjs <recording> <out>/<scenario>/project <home> > tests/fixtures/agy/v<version>-<name>.jsonl`
   (it only replaces folders and names). Add the name to `AGY_RECORDINGS` in `tests/helpers/agy-replay.ts` with a line saying what it
   shows, then run `npx vitest run tests/agy-replay.test.ts`: each recording must deliver every prompt, end every turn once and
   report **no drift**. Write assertions for new behaviour the app now depends on.
7. **Reporter plugin**: `agy plugin list --json` (private HOME) still lists `youcoded-reporter` enabled after a chat, and sub-agent
   cards still fill. If hooks changed, raise `REPORTER_VERSION`.
8. **Update this file**: the baseline table and "Known differences" below.

Things the rig cannot do: sign in or out (a person does it, on a test copy started with `run-dev.sh --with antigravity`), the window
itself (use `run-dev.sh`), automatic compaction, Windows and macOS.

## Known differences between versions

### 1.5.32 → 1.6.0 (2026-12-17)
- New `session/request_permission` for `read_file`: agy asks before reading a file outside the project (`v160-outside`).
- Write approvals and their updates carry `_meta.antigravity.autoReview.trigger {type: "default_grant", detail}`; `edit_file` updates
  carry `autoReview.decision` / `mode`.
- `write_file` can carry `Append`, and its content an `oldText`; `read_file` can carry `StartLine` / `EndLine`.
- A sub-agent approval nobody answers is failed by agy after 60 s ("permission check failed … timed out"); the turn ends and the reply
  says the step did not run (`v160-sub-timeout`). The app closes the card at that moment.
- Auto mode asks nothing except for YouCoded's own page tools; Default and Accept edits still ask for `.git/hooks` writes.
- Nothing the app did not already handle: the `v160-*` recordings replay with no drift.
- Not yet seen on 1.6.0: `session/load`, `list_resources`, `send_message`, MCP approvals for an outside server.

### Never recorded on any version
`swarm`, `run_workflow`; a sub-agent's own question; automatic compaction; a used-up limit and an expired sign-in (replayed from
documented shapes only).
