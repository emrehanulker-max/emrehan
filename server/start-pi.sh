#!/usr/bin/env bash
set -euo pipefail

# Self-contained Raspberry Pi 4 (ARM64 Linux) launcher for KartPilot.
# Runs strictly inside this project folder without modifying any OS startup files.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

VENV_DIR="$SCRIPT_DIR/.venv"
if [[ ! -x "$VENV_DIR/bin/python" ]]; then
  echo "[KartPilot] Creating Python virtual environment in $VENV_DIR ..."
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip
  "$VENV_DIR/bin/pip" install -r "$SCRIPT_DIR/requirements.txt"
fi

export KARTPILOT_DATA_DIR="${KARTPILOT_DATA_DIR:-$SCRIPT_DIR/data}"
export KARTPILOT_HOST="${KARTPILOT_HOST:-0.0.0.0}"
export KARTPILOT_PORT="${KARTPILOT_PORT:-8420}"

mkdir -p "$KARTPILOT_DATA_DIR"

echo "[KartPilot] Data dir : $KARTPILOT_DATA_DIR"
echo "[KartPilot] Listening: http://$KARTPILOT_HOST:$KARTPILOT_PORT"
echo "[KartPilot] Secrets  : $KARTPILOT_DATA_DIR/secrets.json (auto-generated on first run)"

exec "$VENV_DIR/bin/python" -m uvicorn app.main:create_app --factory \
  --host "$KARTPILOT_HOST" \
  --port "$KARTPILOT_PORT"
