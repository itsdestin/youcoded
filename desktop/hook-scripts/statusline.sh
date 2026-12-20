#!/usr/bin/env bash
# Claude Code status line script
# Line 1: Session name (bold, if named)
# Line 2: Model + context remaining
# Line 3: Rate limit info (from Claude Code's own rate_limits stdin payload)
# Line 4: Announcement (if active)
# WHY (2026-12 cleanup): the old "sync status" line and the "Toolkit version"
# text are gone. Nothing writes ~/.claude/.sync-status or .sync-warnings any
# more (the sync system keeps its state in .sync-warnings.json), so that line
# only ever printed "No Sync Status".

# Source shared infrastructure (trap handlers, error capture, rotation)
HOOK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ -f "$HOOK_DIR/lib/hook-preamble.sh" ]] && source "$HOOK_DIR/lib/hook-preamble.sh"

# Read session JSON from stdin and extract fields
SESSION=$(cat)

STATUSLINE_LOG="$HOME/.claude/statusline.log"
PARSED=$(echo "$SESSION" | node -e "
const SEP='\x1f';
const fs=require('fs');
const path=require('path');
let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
  try{const j=JSON.parse(d);
    const name=j.session_name||'';
    const sid=j.session_id||'';
    const m=j.model?.display_name||j.model?.id||'unknown';
    const rem=j.context_window?.remaining_percentage!=null?Math.round(j.context_window.remaining_percentage):100;
    const home=process.env.HOME||process.env.USERPROFILE||'';
    // --- Rate limits: Line 4 + ~/.claude/.usage-cache.json ---
    // No token-reading usage fetch here (legal reason: see git history of the retired statusline-rate-limits test).
    // Claude Code itself hands this script the same figures as rate_limits
    // (CC >= 2.1.80, docs: code.claude.com/docs/en/statusline#rate-limit-usage):
    //   rate_limits.<five_hour|seven_day>.used_percentage  0-100
    //   rate_limits.<five_hour|seven_day>.resets_at        Unix epoch SECONDS
    // It appears only for Pro/Max logins and only after the first API reply of a
    // session; each window may be absent on its own, and CC drops a window once
    // its reset time has passed. The cache keeps the shape every reader already
    // parses — {five_hour:{utilization, resets_at: ISO string}, seven_day:{...}}
    // (ipc-handlers buildStatusData, StatusBar chips, UsageCard, Android
    // SessionService) — so nothing downstream had to change.
    let usage=null;
    const cachePath=home?path.join(home,'.claude','.usage-cache.json'):'';
    try{
      const rl=j.rate_limits;
      if(rl&&typeof rl==='object'){
        usage={};
        for(const w of ['five_hour','seven_day']){
          const src=rl[w];
          if(!src||src.used_percentage==null)continue;
          const win={utilization:Math.round(src.used_percentage)};
          const n=Number(src.resets_at);
          // Seconds per the docs; a value already in milliseconds is left alone.
          if(Number.isFinite(n)&&n>0)win.resets_at=new Date(n>1e11?n:n*1000).toISOString();
          usage[w]=win;
        }
        if(cachePath){try{fs.writeFileSync(cachePath,JSON.stringify(usage))}catch(_){}}
      }else if(cachePath&&fs.existsSync(cachePath)){
        // No rate_limits yet (before the first reply, or not a Pro/Max login):
        // keep showing the last known figures, but drop any window whose reset
        // time has passed so yesterday's exhausted bar never reads as today's.
        // Nothing refreshes this file between sessions any more, so this is the
        // only place stale windows get cleared.
        const old=JSON.parse(fs.readFileSync(cachePath,'utf8'));
        usage={};let pruned=false;
        for(const w of ['five_hour','seven_day']){
          const win=old&&old[w];
          if(!win||win.utilization==null)continue;
          const t=win.resets_at?Date.parse(win.resets_at):NaN;
          if(Number.isFinite(t)&&t<=Date.now()){pruned=true;continue}
          usage[w]=win;
        }
        if(pruned){try{fs.writeFileSync(cachePath,JSON.stringify(usage))}catch(_){}}
      }
    }catch(_){usage=null}
    // Render Line 4 exactly as before: each window coloured by its own
    // percentage (green <50, yellow <80, red >=80), 12-hour reset times.
    let usageLine='';
    if(usage){
      const GREEN='\x1b[92m',YELLOW='\x1b[33m',RED='\x1b[31m',RESET='\x1b[0m';
      const colorFor=p=>p>=80?RED:p>=50?YELLOW:GREEN;
      const tfmt={hour:'numeric',minute:'2-digit',hour12:true};
      const parts=[];
      const f=usage.five_hour;
      if(f&&f.utilization!=null){
        const r=f.resets_at?new Date(f.resets_at):null;
        const when=r&&!isNaN(r)?': Resets at '+r.toLocaleTimeString('en-US',tfmt):'';
        parts.push(colorFor(f.utilization)+'5h ('+f.utilization+'%)'+when+RESET);
      }
      const sv=usage.seven_day;
      if(sv&&sv.utilization!=null){
        const r=sv.resets_at?new Date(sv.resets_at):null;
        const when=r&&!isNaN(r)?': Resets on '+r.toLocaleDateString('en-US',{weekday:'long'})+' at '+r.toLocaleTimeString('en-US',tfmt):'';
        parts.push(colorFor(sv.utilization)+'7d ('+sv.utilization+'%)'+when+RESET);
      }
      usageLine=parts.join(RESET+' | '+RESET);
    }
    console.log(name+SEP+m+SEP+rem+SEP+sid+SEP+usageLine);
    // Write session stats JSON for desktop/Android status bar widgets
    // Field mapping from Claude Code's actual status line JSON structure:
    //   cost.total_cost_usd, cost.total_duration_ms, cost.total_api_duration_ms,
    //   cost.total_lines_added, cost.total_lines_removed,
    //   context_window.total_input_tokens, context_window.total_output_tokens,
    //   context_window.current_usage.cache_read_input_tokens,
    //   context_window.current_usage.cache_creation_input_tokens,
    //   context_window.context_window_size
    //   context_window.used_percentage, model.id  (both for main/claude-auto-compact.ts)
    //
    // used_percentage / remaining_percentage (CC >= 2.1.336) are measured against the AUTO-COMPACT size, not context_window_size,
    // and the payload never says what that size is. Never multiply one by the other.
    //
    // WHAT THESE ACTUALLY MEAN (read out of the shipped CLI binary, v2.1.259,
    // 2026-09-03 — the `context_window` object is built by one function):
    //   total_input_tokens = input + cache_creation + cache_read of the CURRENT
    //                        request. It is the WHOLE prompt, cached part
    //                        INCLUDED — NOT Anthropic's raw `input_tokens`,
    //                        which is only the uncached remainder. Anything
    //                        that adds the cache reads back on top of this
    //                        counts them twice; that is exactly how the status
    //                        bar's Reuse chip got stuck under 50% (fixed in
    //                        renderer/state/cache-reuse.ts).
    //   total_output_tokens = the CURRENT request's output_tokens. Not a
    //                        session total — a 42-hour session read 713 here.
    //   current_usage      = that same current request's raw usage object, so
    //                        the cache numbers below share its scope.
    // Nothing under `context_window` accumulates across a session; only the
    // `cost.*` fields do.
    if(sid){
      const c=j.cost||{};const cw=j.context_window||{};const cu=cw.current_usage||{};
      const stats={
        costUsd:c.total_cost_usd??null,
        inputTokens:cw.total_input_tokens??null,
        outputTokens:cw.total_output_tokens??null,
        cacheReadTokens:cu.cache_read_input_tokens??null,
        cacheCreationTokens:cu.cache_creation_input_tokens??null,
        contextTokens:cw.context_window_size??null,
        contextUsedPercent:cw.used_percentage??null,
        modelId:j.model?.id??null,
        duration:c.total_duration_ms!=null?c.total_duration_ms/1000:null,
        apiDuration:c.total_api_duration_ms!=null?c.total_api_duration_ms/1000:null,
        linesAdded:c.total_lines_added??null,
        linesRemoved:c.total_lines_removed??null,
      };
      if(home){
        const p=path.join(home,'.claude','.session-stats-'+sid+'.json');
        try{fs.writeFileSync(p,JSON.stringify(stats))}catch(_){}
      }
    }
  }catch(e){console.error('statusline parse error: '+e.message);console.log(SEP+'unknown'+SEP+'100'+SEP)}
})" 2>>"$STATUSLINE_LOG")

IFS=$(printf '\037') read -r SESSION_NAME MODEL REMAINING SESSION_ID USAGE_LINE <<< "$PARSED"

# Defaults if node failed
MODEL=${MODEL:-unknown}
REMAINING=${REMAINING:-100}

# Persist context remaining for desktop app status bar
[[ -n "$SESSION_ID" ]] && printf '%s' "$REMAINING" > "$HOME/.claude/.context-${SESSION_ID}" 2>/dev/null

# Fall back to topic file if session_name is empty, default to "New Session"
if [[ -z "$SESSION_NAME" && -n "$SESSION_ID" ]]; then
    TOPIC_FILE="$HOME/.claude/topics/topic-${SESSION_ID}"
    if [[ -n "$TOPIC_FILE" && -f "$TOPIC_FILE" ]]; then
        SESSION_NAME=$(cat "$TOPIC_FILE" 2>/dev/null | tr -d '\n\r')
    fi
    SESSION_NAME="${SESSION_NAME:-New Session}"
fi

# ANSI colors (single-quoted for printf %b compatibility)
BOLD='\033[1m'
WHITE='\033[97m'
GREEN='\033[92m'
YELLOW='\033[33m'
RED='\033[31m'
DIM='\033[90m'
RESET='\033[0m'

# --- Git repo/branch detection ---
GIT_INFO=""
if command -v git &>/dev/null; then
    _BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null) || _BRANCH=""
    if [[ -n "$_BRANCH" ]]; then
        # WHY the origin's name, not the folder's (Destin, 2026-10-16): a session's worktree folder is named after
        # the session, so "work-cards-20261014/session/work-cards-20261014" said nothing about which repo it was.
        _URL=$(git remote get-url origin 2>/dev/null) || _URL=""
        if [[ -n "$_URL" ]]; then
            _REPO=$(basename "${_URL%/}" .git)
        else
            _COMMON=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || _COMMON=""
            if [[ "$(basename "$_COMMON")" == ".git" ]]; then _REPO=$(basename "$(dirname "$_COMMON")"); else _REPO=$(basename "$(git rev-parse --show-toplevel 2>/dev/null)" 2>/dev/null) || _REPO=""; fi
        fi
        if [[ -n "$_REPO" ]]; then
            GIT_INFO="${_REPO}/${_BRANCH}"
        else
            GIT_INFO="${_BRANCH}"
        fi
    fi
fi

# Persist git branch for desktop app status bar (chat view widget)
[[ -n "$SESSION_ID" ]] && printf '%s' "$GIT_INFO" > "$HOME/.claude/.gitbranch-${SESSION_ID}" 2>/dev/null

# --- Line 1: Session name (only when named) ---
if [[ -n "$SESSION_NAME" ]]; then
    # WHY: only the colour codes need %b; the name goes through %s so backslashes in it
    # (e.g. C:\new path, \c) print literally instead of being treated as escapes.
    printf '%b%s%b\n' "${BOLD}${WHITE}" "$SESSION_NAME" "$RESET"
fi

# --- Line 2: Model + Context Remaining ---
if [ "$REMAINING" -lt 20 ] 2>/dev/null; then
    CTX_COLOR="$RED"
elif [ "$REMAINING" -lt 50 ] 2>/dev/null; then
    CTX_COLOR="$YELLOW"
else
    CTX_COLOR="$GREEN"
fi

MODEL_LINE="${DIM}${MODEL}${RESET}"
CYAN='\033[36m'
[[ -n "$GIT_INFO" ]] && MODEL_LINE="${MODEL_LINE}  ${DIM}|${RESET}  ${CYAN}{${GIT_INFO}}${RESET}"
MODEL_LINE="${MODEL_LINE}  ${DIM}|${RESET}  ${CTX_COLOR}Context Remaining: ${REMAINING}%${RESET}"
printf '%b\n' "$MODEL_LINE"

# --- Line 3: Rate limit info (from Claude Code's rate_limits payload) ---
# Rendered by the parser above straight from the stdin JSON; nothing here reads
# a token or touches the network (legal reason: see git history of the retired statusline-rate-limits test). Empty until Claude Code sends rate_limits (after the
# first reply of a session, Pro/Max only) and no earlier figures are cached.
# USAGE_LINE carries raw ANSI bytes from node — %s, not %b, so they are not
# reinterpreted (same reason as the announcement fragment below).
if [[ -n "$USAGE_LINE" ]]; then
    printf '%s\n' "$USAGE_LINE"
fi

# --- Line 4: Announcement ---
# WHY announcement-only (2026-10-02): this line used to lead with the toolkit's
# version from toolkit-state/update-status.json. Only the archived youcoded-core
# toolkit ever wrote that file, so on old installs it froze on "Update Available
# | Run /update" — a command that no longer exists — and on new installs the
# announcement never showed at all, because it was printed inside that branch.
CACHE_FILE="$HOME/.claude/.announcement-cache.json"
ANNOUNCEMENT_FRAGMENT=""
if [[ -f "$CACHE_FILE" ]] && command -v node &>/dev/null; then
    ANNOUNCEMENT_FRAGMENT=$(node -e "
const fs = require('fs');
try {
    const cache = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    if (!cache.message) process.exit(0);
    const STALE_MS = 7 * 24 * 60 * 60 * 1000;
    if ((Date.now() - new Date(cache.fetched_at).getTime()) >= STALE_MS) process.exit(0);
    const d = new Date();
    const today = d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
    if (cache.expires && cache.expires < today) process.exit(0);
    // WHY strip (security audit SC-8): the message is remote text and is written raw to the
    // terminal. Drop escape sequences and control characters (older caches may hold them).
    const msg = String(cache.message)
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\x5c)?/g, '')
        .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '')
        .replace(/\x1b[@-_]/g, '')
        .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+/g, ' ')
        .trim().slice(0, 300);
    if (!msg) process.exit(0);
    process.stdout.write('\x1b[1;33m\u2605 ' + msg + '\x1b[0m');
} catch (_) {}
" "$CACHE_FILE" 2>/dev/null) || ANNOUNCEMENT_FRAGMENT=""
fi

if [[ -n "$ANNOUNCEMENT_FRAGMENT" ]]; then
    # Announcement fragment contains raw ANSI bytes from node — use %s
    # (literal string) not %b (escape-interpreting) to avoid reinterpretation
    printf '%s\n' "$ANNOUNCEMENT_FRAGMENT"
fi
