#!/bin/bash
# PostToolUse hook: asks Claude to name the conversation when the app asks (session-namer.ts owns
# the policy). Gates: $YOUCODED_NAMING_MODE_FILE (off|basic|ai, per app instance, so dev cannot retune
# the built app) and $TOPIC_DIR/ask-<id>. A missing mode file means a `claude` outside YouCoded:
# fall back to a timer so it still gets named.

INPUT=$(cat)
SESSION_ID=$(echo "$INPUT" | node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{console.log(JSON.parse(d).session_id||'')}catch{console.log('')}})" 2>/dev/null)

if [ -z "$SESSION_ID" ]; then
    exit 0
fi

TOPIC_DIR="$HOME/.claude/topics"
mkdir -p "$TOPIC_DIR"

# Prune topic files after 30 days, like conversation-index.json; at most once a day.
PRUNE_MARKER="$TOPIC_DIR/.prune-marker"
NOW=$(date +%s)
DO_PRUNE=false
if [ ! -f "$PRUNE_MARKER" ]; then
    DO_PRUNE=true
else
    LAST_PRUNE=$(head -1 "$PRUNE_MARKER" 2>/dev/null)
    [[ ! "$LAST_PRUNE" =~ ^[0-9]+$ ]] && LAST_PRUNE=0
    if [ $((NOW - ${LAST_PRUNE:-0})) -ge 86400 ]; then
        DO_PRUNE=true
    fi
fi
if [ "$DO_PRUNE" = true ]; then
    find "$TOPIC_DIR" -name "topic-*" -mtime +30 -delete 2>/dev/null
    find "$TOPIC_DIR" -name "marker-*" -mtime +30 -delete 2>/dev/null
    # Asks the app made for a session that never ran another tool call.
    find "$TOPIC_DIR" -name "ask-*" -mtime +30 -delete 2>/dev/null
    echo "$NOW" > "$PRUNE_MARKER"
fi

TOPIC_FILE="$TOPIC_DIR/topic-$SESSION_ID"
ASK_FILE="$TOPIC_DIR/ask-$SESSION_ID"

CURRENT_TOPIC=""
[ -f "$TOPIC_FILE" ] && CURRENT_TOPIC=$(head -1 "$TOPIC_FILE" 2>/dev/null)

MODE_FILE="${YOUCODED_NAMING_MODE_FILE:-$TOPIC_DIR/naming-mode}"
MODE=$(head -1 "$MODE_FILE" 2>/dev/null)
if [ -n "$MODE" ]; then
    # Off and Basic must not even ask: the interruption is the cost.
    [ "$MODE" = "ai" ] || exit 0
    # AI naming, but this reply is not one of the scheduled reviews.
    [ -f "$ASK_FILE" ] || exit 0
    # Consume the ask BEFORE emitting, so one review asks exactly once even
    # when several tool calls land inside the same reply.
    rm -f "$ASK_FILE"
else
    # No mode file — a `claude` run outside YouCoded, which schedules no reviews.
    # Keep the original timer so those conversations still get named.
    MARKER="$TOPIC_DIR/marker-$SESSION_ID"
    if [ "$CURRENT_TOPIC" = "New Session" ] || [ -z "$CURRENT_TOPIC" ]; then
        INTERVAL=120
    else
        INTERVAL=600
    fi
    if [ -f "$MARKER" ]; then
        LAST=$(head -1 "$MARKER")
        ELAPSED=$((NOW - LAST))
        if [ "$ELAPSED" -lt "$INTERVAL" ]; then
            exit 0
        fi
    fi
    echo "$NOW" > "$MARKER"
fi

if [ ! -f "$TOPIC_FILE" ] || [ ! -s "$TOPIC_FILE" ]; then
    echo "New Session" > "$TOPIC_FILE"
fi

# Quoted in the injected command so a HOME with a space still works.
if [ -z "$CURRENT_TOPIC" ] || [ "$CURRENT_TOPIC" = "New Session" ]; then
    MSG="[Auto-Title] This conversation has no title yet. Run this Bash command NOW, before anything else: echo \"Topic Here\" > \"$TOPIC_FILE\" — replace Topic Here with a 3-5 word Title Case summary of this conversation. Do NOT skip this."
else
    MSG="[Auto-Title] This conversation is titled \"$CURRENT_TOPIC\". If that still describes it, do nothing at all — no tool call, no mention of this reminder. ONLY if the conversation has since moved to a genuinely different topic, run: echo \"New Title\" > \"$TOPIC_FILE\" (3-5 words, Title Case)."
fi
ESCAPED=$(echo "$MSG" | sed 's/\\/\\\\/g; s/"/\\"/g')
echo "{\"hookSpecificOutput\":{\"hookEventName\":\"PostToolUse\",\"additionalContext\":\"$ESCAPED\"}}"
