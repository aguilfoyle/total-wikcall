#!/bin/bash
# Reindex helper, suitable for launchctl or cron.
#
# Required env vars:
#   PROJECT_DIR  -- absolute path to this repo
#   VAULT_PATH   -- absolute path to your Obsidian vault
#
# Optional env vars (with defaults):
#   SQLITE_PATH  -- default: $HOME/.local/share/total-wikcall/brain.db
#   OLLAMA_HOST  -- default: http://localhost:11434

set -e

: "${SQLITE_PATH:=$HOME/.local/share/total-wikcall/brain.db}"
: "${OLLAMA_HOST:=http://localhost:11434}"
: "${PROJECT_DIR:?PROJECT_DIR must be set to the path of this repo}"
: "${VAULT_PATH:?VAULT_PATH must be set to your Obsidian vault root}"

export SQLITE_PATH OLLAMA_HOST VAULT_PATH

# Load nvm if present so launchd picks up the right Node version.
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"

cd "$PROJECT_DIR"
echo "$(date -Iseconds) Starting reindex..."
node dist/cli/index.js reindex 2>&1
echo "$(date -Iseconds) Reindex complete."
