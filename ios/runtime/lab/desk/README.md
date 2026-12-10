# Claude Code inside the page: the experiment's scripts and first numbers

Card #89. Destin, 2026-12-07: find out whether the real, unmodified Claude Code can run on an iPhone inside the app's
web engine (the one place iOS allows fast code), and how it would feel. Decision so far: it will require iOS 27.

These are throwaway measuring scripts, kept so the numbers can be re-run. They expect the `unkernel` npm package
(MIT and GPL-2.0, Linux compiled to WebAssembly with an arm64 emulator for programs) unpacked beside them as
`uk/package`, and its Alpine image in `cache/`; paths inside are the scratch paths they were run from.

| File | What it measures |
|---|---|
| `t1.mjs` | Under Node: boot, first install of Claude Code, start time, with and without the engine's JIT |
| `t2.mjs` | Under Node: memory as five Claude Codes run in one box |
| `server.mjs` | In Chromium: stands in for the app and runs the phone's own `../box.html` and `../box-worker.mjs` unchanged (same isolation headers, byte ranges, name lookups and relay wire format as `LabRunner.swift` / `LabRelay.swift`) |
| `../box.html`, `../box-worker.mjs` | On the phone, lab stage 4 (request file containing `box`): the Linux box in a worker of a hidden page, Claude Code installed and started in it |
| `../probe.html`, `../probe-worker.js` | On the phone (LabRunner.swift): what the web engine offers |
| `../box-term.html` | On the phone, lab stage 5 (request file containing `term`): a bare full-screen terminal into the box with Claude Code started in it, a lasting disk, and buttons for the keys a phone lacks, paste, and opening the sign-in link. On the desk: `PAGE=box-term.html STEPS='text to wait for>>>keys to type|||…' SHOT=file.png` |
| `iphone15promax-ios26.7.3.jsonl`, `iphone15promax-ios27.2.1.jsonl` | The phone probe's raw findings, before and after the system update |

## Numbers (2026-12-07, this laptop unless said)

- Box boots in 0.2 s. First install of Claude Code 2.1.339 (Anthropic's own download, 297 MB): about 65 s.
- `claude -p hi` up to "Not logged in": 4.2 s under Node, 7 to 8 s with the JIT off, 5 s in a Chromium worker,
  12 to 18 s on a page's main thread (so the box belongs in a worker).
- One download through the first relay took 328 s from the worker against 66 s on the main thread. With the relay's
  "ack" flow control (2026-12-08: the app reads on only while fewer than 16 pieces wait in the page) the same
  install takes 17 s, on a heavily loaded machine. The first relay let the download pile up in the page.
- Memory: about 420 MB for the box with Claude Code installed in memory; each further idle Claude Code about 25 MB.
- iPhone 15 Pro Max, iOS 26.7.3, in a hidden WKWebView on an app-served address: plain speed equal to the laptop
  per core; 20,000 small modules compiled in 1.1 s; OPFS 64 MB written in 35 ms; a page is ended by iOS at about
  1.9 GB of WebAssembly memory; no JSPI (the engine needs it; Safari 27), no 64-bit memory, not cross-origin
  isolated (so no shared memory between threads, so one CPU).

## iOS 27.2.1 (2026-12-08, same phone)

JSPI is there, the app-served page is cross-origin isolated and shared memory works, so the engine's needs are met.
Speed and the memory ceiling are unchanged (the page is ended at about 1.9 GB plain, 2.0 GB shared). Still no 64-bit
memory.

## The box on the phone (2026-12-09, build 16, `iphone15promax-ios27.2.1-box.jsonl`)

It works. In a hidden page of the app, with the app carrying its internet: Linux up in 0.1 s; Claude Code 2.1.340
downloaded and installed in 15 s (112 MB over Wi-Fi); `claude -p hi` up to "Not logged in" in 3.7 s, then 3.1 s
(faster than this laptop under Node); the whole run 27 s; the page was not ended by iOS. Guest memory after install:
8 MB used, 305 MB held by Claude Code's files (they live in memory until the box has a disk). Three relay
connections closed with an error during the second start: not looked into yet.

Freezing a box with Claude Code installed (under Node, `t3`): 0.3 s to save, 0.5 s to reopen, 349 MB saved (mostly
those in-memory files).

## A lasting disk (2026-12-10, Chromium, `disk=1`)

With the box's disk kept in the page's private storage (OPFS), a second start finds Claude Code already installed
(0.2 s instead of a download), and its 300 MB no longer sits in the box's memory (2 MB "shared" against 305).
Opening the disk takes under 0.2 s.

## Signed in and answering on the phone (2026-12-10, builds 17 and 18)

In the test terminal (stage 5) Destin signed in to his Claude account from Claude Code's own sign-in screen (link
opened in the phone's browser, code pasted back) and Claude Code answered "hi" in 2 s. The connection survived the
trip to the browser and back. After installing build 18 over 17 the sign-in was still there: the box's OPFS disk
survives an app update. Box memory with one idle signed-in session, by `free`: 59 MB used, 205 MB file cache, of
1280. No relay errors. Box start 0.3 s to a shell.

Found on the way: iOS lays its keyboard toolbar over the bottom of the page (the key row moved to the top in 18);
three-finger tap pastes into the terminal.

## Not measured yet

Working sessions side by side, a long task (memory, heat, battery), leaving the app mid-task, saving and reopening a
running box, the box's disk in OPFS, sharing the phone's Documents folder, the lasting disk on the phone.
