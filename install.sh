#!/usr/bin/env bash
# Install the agent pipeline: the agentctl wrapper, state dirs, this machine's config, the council skill,
# and the pump timer.
#   ./install.sh [folder that holds your repo checkouts]
# Safe to re-run. Does not touch T3 Code, Tailscale or any other service.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"

missing=0
for bin in bun gh git claude codex flock timeout systemctl; do
  command -v "$bin" >/dev/null || { echo "missing: $bin" >&2; missing=1; }
done
[ "$missing" = 0 ] || { echo "install the missing tools above, then re-run" >&2; exit 1; }
gh auth status >/dev/null 2>&1 || { echo "gh is not logged in: run 'gh auth login' (scopes: repo, workflow)" >&2; exit 1; }

# The pump runs under systemd, which doesn't see your shell's PATH: bake in where the tools live now.
PUMP_PATH="$HOME/.local/bin"
for bin in bun gh git claude codex flock timeout; do
  d="$(dirname "$(command -v "$bin")")"
  case ":$PUMP_PATH:" in *":$d:"*) ;; *) PUMP_PATH="$PUMP_PATH:$d" ;; esac
done
PUMP_PATH="$PUMP_PATH:/usr/local/bin:/usr/bin:/bin"

mkdir -p "$HOME/.local/bin" "$HOME/.config/systemd/user"
cat > "$HOME/.local/bin/agentctl" <<WRAP
#!/usr/bin/env bash
exec "$(command -v bun)" "$ROOT/agentctl.ts" "\$@"
WRAP
chmod +x "$HOME/.local/bin/agentctl"
install -d -m 700 "$HOME/.agent-workflow" "$HOME/.agent-workflow/secrets"

# This machine's config (~/.agent-workflow/config.json): the folder that holds your repo checkouts, and whose
# repos are in scope, which starts as the account gh is logged in as. The repo itself names neither.
# A re-run keeps what the file says; a folder given here replaces the one in it.
AGENTCTL="$HOME/.local/bin/agentctl"
if [ $# -gt 0 ]; then
  "$AGENTCTL" init "$1"
elif ! "$AGENTCTL" init 2>/dev/null; then
  [ -t 0 ] || { echo "usage: ./install.sh <folder that holds your repo checkouts>" >&2; exit 1; }
  read -r -p "Folder that holds your repo checkouts (for example ~/code): " REPOS_DIR
  "$AGENTCTL" init "$REPOS_DIR"
fi

# Plan jobs make product decisions with the council skill. Link the repo's copy unless you already have one
# (a link left dangling by a moved clone is replaced).
SKILL="$HOME/.claude/skills/council"
if [ ! -e "$SKILL" ]; then
  mkdir -p "$HOME/.claude/skills"
  ln -sfn "$ROOT/skills/council" "$SKILL"
fi

sed "s#@PATH@#$PUMP_PATH#" "$ROOT/systemd/agent-pump.service" > "$HOME/.config/systemd/user/agent-pump.service"
cp "$ROOT/systemd/agent-pump.timer" "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now agent-pump.timer

case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "note: add ~/.local/bin to your PATH so agents can run 'agentctl'" ;; esac
if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null)" != "yes" ]; then
  echo "note: enable lingering so the timer runs while you're logged out: sudo loginctl enable-linger $USER"
fi
echo "installed. Next: create the T3 control thread (README → Set up from scratch), then run: agentctl doctor"
