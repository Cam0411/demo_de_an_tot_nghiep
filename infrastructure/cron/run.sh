#!/usr/bin/env bash
# Usage: run.sh <python module> [args...]   e.g. run.sh connectors.ga4.connector --dry-run
# Runs inside the data-engine venv and skips the run if the previous one for that module is still going.
# The env file is parsed by the application itself (not by bash), so passwords may contain any character.
set -euo pipefail
ROOT="${DATA_PLATFORM_ROOT:-/opt/data-platform}"
export DATA_PLATFORM_ENV_FILE="${DATA_PLATFORM_ENV:-/etc/data-platform/data-platform.env}"
cd "$ROOT/data-engine"
LOCK="/tmp/data-platform-${1//[^a-zA-Z0-9]/_}.lock"
exec flock -n "$LOCK" .venv/bin/python -m "$@"
