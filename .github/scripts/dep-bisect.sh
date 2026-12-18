#!/usr/bin/env bash
# The deterministic bisect lives in dep-bisect.mjs (ported from
# fs-eng/perfqa-update, replacing this repo's earlier bash port - see its
# header). This wrapper keeps the old file name because the repair agent's
# pre-agent step (.github/workflows/shared/dependency-update.md, compiled into
# dependency-agent.lock.yml) calls `bash "$ROOT/.github/scripts/dep-bisect.sh"`
# from each red project's directory: keeping the name keeps that call, and the
# compiled lock, unchanged. Same arguments, same exit codes, same cwd (the
# project directory, which may be a subdirectory such as
# guide/results-viewer-react).
#
# Not `exec`: a step timeout or a cancelled run sends SIGTERM/SIGINT, and Node
# exits on those without running dep-bisect.mjs's own restore - which the old
# bash bisect's `trap ... EXIT` did run. A killed bisect would then leave a
# trial's half-way package-lock.json for the agent's first checkpoint to save
# and push. So this shell keeps the lockfile it started with (the PR's full
# lockfile - what the bisect restores on any abnormal exit) and, when it is
# signalled, stops node and puts that lockfile back itself. node_modules is not
# re-synced here: a cancelled step has no time for an install.
set -u

script="$(dirname "${BASH_SOURCE[0]}")/dep-bisect.mjs"
# No lockfile: nothing to protect, and dep-bisect.mjs reports the error.
[ -f package-lock.json ] || exec node "$script" "$@"

saved=$(mktemp)
cp package-lock.json "$saved"
child=""

# shellcheck disable=SC2317,SC2329  # reached only through the trap below
on_signal() {
  trap - TERM INT
  if [ -n "$child" ]; then
    kill -TERM "$child" 2>/dev/null
    wait "$child" 2>/dev/null
  fi
  git checkout -- . 2>/dev/null
  cp "$saved" package-lock.json
  rm -f "$saved"
  echo "::warning::dep-bisect: interrupted - the pull request's package-lock.json was put back; node_modules may not match it" >&2
  exit 143
}
trap on_signal TERM INT

node "$script" "$@" &
child=$!
wait "$child"
rc=$?
rm -f "$saved"
exit "$rc"
