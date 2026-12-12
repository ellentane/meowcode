#!/bin/sh
# Runs the build `bun fork update` installed. Copy it to ~/.local/bin/meowcode.
# CLAUDE_CONFIG_DIR keeps Meowcode's settings, sessions and cat apart from any
# stock install's ~/.claude; set it yourself to use another directory.
: "${CLAUDE_CONFIG_DIR:=$HOME/.local/share/meowcode/config}"
export CLAUDE_CONFIG_DIR
exec "$HOME/.local/share/meowcode/meowcode-current" "$@"
