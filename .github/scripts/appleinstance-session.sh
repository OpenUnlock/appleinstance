#!/usr/bin/env bash
set -euo pipefail

command="${1:?prepare, save, or run is required}"

: "${GITHUB_WORKSPACE:?GITHUB_WORKSPACE is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_RUN_ID:?GITHUB_RUN_ID is required}"
: "${STATE_BRANCH:?STATE_BRANCH is required}"
: "${STATE_PATH:?STATE_PATH is required}"
: "${PERSISTENCE_MODE:?PERSISTENCE_MODE is required}"

state_checkout="${RUNNER_TEMP}/appleinstance-state"
session_workspace="${GITHUB_WORKSPACE}/${WORKSPACE_PATH:-session-workspace}"
snapshot="${RUNNER_TEMP}/appleinstance-snapshot"
artifact_state="${RUNNER_TEMP}/appleinstance-artifact-state"
control_path="${STATE_PATH}/control.json"

validate_relative_path() {
  case "$1" in
    ""|/*|*..*|"."|"./"*) echo "Unsafe path rejected: $1" >&2; exit 2 ;;
  esac
}

validate_relative_path "$STATE_PATH"
validate_relative_path "${WORKSPACE_PATH:-session-workspace}"

prepare_state_checkout() {
  rm -rf "$state_checkout"
  mkdir -p "$state_checkout"
  if git ls-remote --exit-code --heads origin "refs/heads/${STATE_BRANCH}" >/dev/null 2>&1; then
    git clone --quiet --branch "$STATE_BRANCH" --single-branch "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" "$state_checkout"
  else
    git init --quiet "$state_checkout"
    git -C "$state_checkout" remote add origin "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
    git -C "$state_checkout" checkout --quiet --orphan "$STATE_BRANCH"
  fi
  git -C "$state_checkout" config user.name "github-actions[bot]"
  git -C "$state_checkout" config user.email "41898282+github-actions[bot]@users.noreply.github.com"
}

restore_state() {
  mkdir -p "$session_workspace"
  if [[ "${RESTORE_STATE:-true}" == "true" && -d "${state_checkout}/${STATE_PATH}/workspace" ]]; then
    rm -rf "${session_workspace:?}"/*
    tar -C "${state_checkout}/${STATE_PATH}/workspace" -cf - . | tar -C "$session_workspace" -xf -
  fi
}

sanitize_snapshot() {
  find "$snapshot/workspace" -type f -size +20M -delete 2>/dev/null || true
  find "$snapshot/workspace" -type d \( -name .git -o -name node_modules -o -name .cache -o -name Caches -o -name Cache -o -name tmp -o -name temp \) -prune -exec rm -rf {} + 2>/dev/null || true
  find "$snapshot/workspace" -type f \( -name '*.pem' -o -name '*.p12' -o -name '*.key' -o -name '.env' -o -name '.env.*' -o -name '*credentials*' -o -name '*secret*' -o -name '*token*' \) -delete 2>/dev/null || true
}

build_snapshot() {
  rm -rf "$snapshot"
  mkdir -p "$snapshot/workspace"
  if [[ -d "$session_workspace" ]]; then
    tar -C "$session_workspace" \
      --exclude='.git' --exclude='node_modules' --exclude='.cache' --exclude='Caches' \
      --exclude='*.pem' --exclude='*.p12' --exclude='*.key' --exclude='.env' --exclude='.env.*' \
      -cf - . | tar -C "$snapshot/workspace" -xf -
  fi
  sanitize_snapshot
  SNAPSHOT_DIR="$snapshot/workspace" python3 - <<'PY'
import json
import os
from pathlib import Path

files = []
for path in sorted(Path(os.environ["SNAPSHOT_DIR"]).rglob("*")):
    if path.is_file():
        files.append(str(path.relative_to(os.environ["SNAPSHOT_DIR"])))
manifest = {
    "timestamp": os.environ["SAVE_TIMESTAMP"],
    "run_id": os.environ["GITHUB_RUN_ID"],
    "run_url": f"{os.environ['GITHUB_SERVER_URL']}/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}",
    "artifact_url": f"{os.environ['GITHUB_SERVER_URL']}/{os.environ['GITHUB_REPOSITORY']}/actions/runs/{os.environ['GITHUB_RUN_ID']}",
    "branch": os.environ["STATE_BRANCH"],
    "path": os.environ["STATE_PATH"],
    "notes": os.environ.get("SESSION_NOTES", ""),
    "websocket_url": os.environ.get("REMOTE_WEBSOCKET_URL", ""),
    "commit_sha": os.environ.get("HEAD_SHA", ""),
    "files": files,
}
Path(os.environ["SNAPSHOT_DIR"]).parent.joinpath("manifest.json").write_text(
    json.dumps(manifest, indent=2) + "\n"
)
PY
}

save_state() {
  export SAVE_TIMESTAMP
  SAVE_TIMESTAMP="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  export HEAD_SHA=""

  if [[ "$PERSISTENCE_MODE" == "branch" || "$PERSISTENCE_MODE" == "both" ]]; then
    if [[ ! -d "$state_checkout/.git" ]]; then
      prepare_state_checkout
    fi
    git -C "$state_checkout" fetch --quiet origin "$STATE_BRANCH" || true
    if git -C "$state_checkout" show-ref --verify --quiet "refs/remotes/origin/$STATE_BRANCH"; then
      git -C "$state_checkout" reset --quiet --hard "origin/$STATE_BRANCH"
    fi
    HEAD_SHA="$(git -C "$state_checkout" rev-parse HEAD 2>/dev/null || true)"
  fi

  build_snapshot

  if [[ "$PERSISTENCE_MODE" == "artifact" || "$PERSISTENCE_MODE" == "both" ]]; then
    rm -rf "$artifact_state"
    mkdir -p "$artifact_state"
    cp -R "$snapshot/." "$artifact_state/"
  fi

  if [[ "$PERSISTENCE_MODE" == "branch" || "$PERSISTENCE_MODE" == "both" ]]; then
    SNAPSHOT_MANIFEST="$snapshot/manifest.json" \
    TARGET_MANIFEST="${state_checkout}/${STATE_PATH}/manifest.json" \
    mkdir -p "${state_checkout}/${STATE_PATH}"
    cp "$snapshot/manifest.json" "${state_checkout}/${STATE_PATH}/manifest.json"

    rm -rf "${state_checkout}/${STATE_PATH}/workspace"
    mkdir -p "${state_checkout}/${STATE_PATH}"
    cp -R "$snapshot/workspace" "${state_checkout}/${STATE_PATH}/workspace"

    mkdir -p "$(dirname "${state_checkout}/${control_path}")"
    printf '{"command":"idle","run_id":"%s"}\n' "$GITHUB_RUN_ID" > "${state_checkout}/${control_path}"

    git -C "$state_checkout" add "$STATE_PATH"
    if git -C "$state_checkout" diff --cached --quiet; then
      echo "No changes to commit to ${STATE_BRANCH}."
      return 0
    fi
    git -C "$state_checkout" commit --quiet -m "Save Apple Instance session ${GITHUB_RUN_ID}"
    HEAD_SHA="$(git -C "$state_checkout" rev-parse HEAD 2>/dev/null || true)"
    git -C "$state_checkout" push --quiet -u origin "$STATE_BRANCH"
    echo "Saved state to branch ${STATE_BRANCH} at commit ${HEAD_SHA}."
  fi
}

read_control() {
  if [[ ! -d "$state_checkout/.git" ]]; then
    return 1
  fi
  git -C "$state_checkout" fetch --quiet origin "$STATE_BRANCH:refs/remotes/origin/$STATE_BRANCH" || return 1
  git -C "$state_checkout" show "origin/${STATE_BRANCH}:${control_path}" 2>/dev/null || true
}

run_session() {
  local started elapsed control command command_run session_seconds
  case "${SESSION_MINUTES:-}" in
    5|6|7|8|9|10) ;;
    *) echo "SESSION_MINUTES must be between 5 and 10." >&2; exit 2 ;;
  esac
  session_seconds=$((SESSION_MINUTES * 60))
  started="$(date +%s)"
  trap 'trap - EXIT INT TERM; save_state || true' EXIT
  trap 'trap - EXIT INT TERM; save_state || true; exit 130' INT TERM
  while true; do
    elapsed=$(( $(date +%s) - started ))
    if (( elapsed >= session_seconds )); then
      break
    fi
    if [[ "$PERSISTENCE_MODE" == "branch" || "$PERSISTENCE_MODE" == "both" ]]; then
      control="$(read_control || true)"
      command="$(printf '%s' "$control" | python3 -c 'import json,sys; data=sys.stdin.read(); print(json.loads(data).get("command","") if data else "")' 2>/dev/null || true)"
      command_run="$(printf '%s' "$control" | python3 -c 'import json,sys; data=sys.stdin.read(); print(json.loads(data).get("run_id","") if data else "")' 2>/dev/null || true)"
      if [[ "$command_run" == "$GITHUB_RUN_ID" && "$command" == "checkpoint" ]]; then
        save_state
        sleep 2
        continue
      elif [[ "$command_run" == "$GITHUB_RUN_ID" && "$command" == "stop" ]]; then
        break
      fi
    fi
    sleep 10
  done
}

case "$command" in
  prepare)
    if [[ "$PERSISTENCE_MODE" == "branch" || "$PERSISTENCE_MODE" == "both" ]]; then
      prepare_state_checkout
      restore_state
      if [[ ! -f "${state_checkout}/${control_path}" ]]; then
        mkdir -p "$(dirname "${state_checkout}/${control_path}")"
        printf '{"command":"idle","run_id":"%s"}\n' "$GITHUB_RUN_ID" > "${state_checkout}/${control_path}"
        git -C "$state_checkout" add "$STATE_PATH"
        git -C "$state_checkout" commit --quiet -m "Initialize Apple Instance session controls"
        git -C "$state_checkout" push --quiet -u origin "$STATE_BRANCH"
      fi
    else
      mkdir -p "$session_workspace"
    fi
    ;;
  save)
    save_state
    ;;
  run)
    if [[ "$PERSISTENCE_MODE" == "branch" || "$PERSISTENCE_MODE" == "both" ]]; then
      if [[ ! -d "$state_checkout/.git" ]]; then
        prepare_state_checkout
      fi
    fi
    run_session
    ;;
  *)
    echo "Unknown command: $command" >&2
    exit 2
    ;;
esac
