#!/usr/bin/env bash
# Start Yandex Browser with a CDP debugging port so yandex-browser-mcp can
# attach to the user's real profile/session via --cdp-endpoint.
#
# Usage:
#   ./scripts/launch-yandex-cdp.sh [port] [extra yandex args...]
#
# Environment:
#   YANDEX_CDP_USER_DATA_DIR  profile directory (default: /tmp/yandex-cdp-profile)
#   YANDEX_CDP_HEADLESS       set to 1 to run headless (default: headed)
#   YANDEX_PATH               explicit Yandex executable path
#
# Note: You can point YANDEX_CDP_USER_DATA_DIR at the real Yandex profile
# (~/Library/Application Support/Yandex/YandexBrowser on macOS) ONLY when
# Yandex Browser is fully quit first. Otherwise use a copy of the profile.
set -euo pipefail

PORT="${1:-9222}"
shift || true
PROFILE="${YANDEX_CDP_USER_DATA_DIR:-/tmp/yandex-cdp-profile}"
HEADLESS="${YANDEX_CDP_HEADLESS:-0}"

find_exe() {
  if [[ -n "${YANDEX_PATH:-}" && -x "${YANDEX_PATH}" ]]; then echo "${YANDEX_PATH}"; return; fi
  for c in \
    "/Applications/Yandex.app/Contents/MacOS/Yandex" \
    "$HOME/Applications/Yandex.app/Contents/MacOS/Yandex" \
    "/usr/bin/yandex-browser" \
    "/usr/bin/yandex-browser-stable" \
    "/opt/yandex/browser/yandex-browser"; do
    [[ -x "$c" ]] && { echo "$c"; return; }
  done
  command -v yandex-browser || command -v yandex-browser-stable || true
}

EXE="$(find_exe)"
if [[ -z "${EXE}" ]]; then
  echo "Yandex Browser not found. Set YANDEX_PATH to the executable." >&2
  exit 1
fi

mkdir -p "$PROFILE"

ARGS=(
  "--remote-debugging-port=${PORT}"
  "--user-data-dir=${PROFILE}"
  "--no-first-run"
  "--no-default-browser-check"
)
if [[ "${HEADLESS}" == "1" ]]; then
  ARGS+=("--headless=new")
fi

echo "Launching: ${EXE}" >&2
echo "  CDP endpoint: http://127.0.0.1:${PORT}" >&2
echo "  Profile:      ${PROFILE}" >&2
echo "Attach with:  node src/index.js --cdp-endpoint http://127.0.0.1:${PORT}" >&2

exec "${EXE}" "${ARGS[@]}" "$@"
