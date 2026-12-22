#!/usr/bin/env bash
# Claude Code status line: session name, model + context left, rate limits, announcement.

SESSION=$(cat)

STATUSLINE_LOG="$HOME/.claude/statusline.log"
# Keep the log short: trim to 200 lines once it passes 400.
if [[ -f "$STATUSLINE_LOG" ]] && (( $(wc -l < "$STATUSLINE_LOG" 2>/dev/null || echo 0) > 400 )); then
    tail -n 200 "$STATUSLINE_LOG" > "$STATUSLINE_LOG.tmp.$$" && mv -f "$STATUSLINE_LOG.tmp.$$" "$STATUSLINE_LOG"
fi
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
    // Rate limits come from the rate_limits field Claude Code sends (Pro/Max, after the first reply),
    // never from a token (tests/statusline-rate-limits.test.ts). The cache keeps the shape the app and
    // Android read: {five_hour:{utilization, resets_at: ISO}, seven_day:{...}}.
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
          // Seconds per the docs; milliseconds are left alone.
          if(Number.isFinite(n)&&n>0)win.resets_at=new Date(n>1e11?n:n*1000).toISOString();
          usage[w]=win;
        }
        if(cachePath){try{fs.writeFileSync(cachePath,JSON.stringify(usage))}catch(_){}}
      }else if(cachePath&&fs.existsSync(cachePath)){
        // No rate_limits yet: show the cached figures, dropping windows already reset.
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
    // Each window coloured by its own percentage (green <50, yellow <80, red).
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
    // Session stats for the status bar. used_percentage is measured against the auto-compact size,
    // not context_window_size. Everything under context_window is the CURRENT request (input already
    // includes cache reads); only cost.* accumulates.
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
        # Name the repo from the origin, not the folder: a worktree folder is named after its session.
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
    # Only the colour codes need %b; the name goes through %s so backslashes print literally.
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

# Line 3: rate limits, from the parser above (no token, no network). %s, not %b: USAGE_LINE
# already holds raw ANSI bytes.
if [[ -n "$USAGE_LINE" ]]; then
    printf '%s\n' "$USAGE_LINE"
fi

# Line 4: announcement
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
    // The message is remote text written raw to the terminal: strip escapes and control characters.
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
    # Raw ANSI bytes from node: %s, not %b.
    printf '%s\n' "$ANNOUNCEMENT_FRAGMENT"
fi
