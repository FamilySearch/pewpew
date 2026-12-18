#!/usr/bin/env bash
# Tests for .github/scripts/dependency-update.mjs: packages that pin each other
# (PERF-4830) - and, at the end, dep-publish.sh's no-PR step summary.
# Modelled on fs-eng/perfqa-update's
# .github/tests/dependency-update.test.sh.
#
# Runs the real script in a throwaway git repo shaped like this one - a root
# npm workspace whose `controller` member declares the packages - stubbing only
# `npm`, so the range and manifest guards, the lockfile splicing, the placement
# check and the report/PR-body output run against real files. The stub is
# driven by env vars and records every call, so tests can assert on what was
# and was not run.
#
#   bash .github/tests/dependency-update.test.sh
#
# Requires: bash, node, git, jq. No framework and no node_modules.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$REPO_ROOT/.github/scripts/dependency-update.mjs"
PASS=0; FAIL=0

ok()   { PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ $# -lt 2 ] || printf '       %s\n' "$2"; }
check(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected '$2', got '$3'"; fi; }
has()  { if grep -qF -- "$2" "$3" 2>/dev/null; then ok "$1"; else bad "$1" "'$2' not found in $3"; fi; }
lacks(){ if grep -qF -- "$2" "$3" 2>/dev/null; then bad "$1" "'$2' unexpectedly found in $3"; else ok "$1"; fi; }

node --check "$SCRIPT" 2>/dev/null && ok "dependency-update.mjs parses" || bad "dependency-update.mjs parses"

ROOT_WORK="$(mktemp -d)"; trap 'rm -rf "$ROOT_WORK"' EXIT
STUB_DIR="$ROOT_WORK/bin"; mkdir -p "$STUB_DIR"

# --- fake npm ----------------------------------------------------------------
#   NPM_OUTDATED       JSON for `npm outdated --json` (default {})
#   NPM_VIEW_VERSIONS  JSON object {"name@range": "ver" | ["ver", ...]} for
#                      `npm view <name@range> version --json`; a spec not in it
#                      gets npm's E404 "No match found for version"
#   NPM_INSTALL_MOVES  name=ver;... applied by `npm install <name@ver>...` at
#                      the root, which, as npm does, also records each named
#                      package in the root package.json and the lockfile's
#                      root entry as ^<ver> dependencies
#   NPM_INSTALL_SPLIT  name - ... except that package is installed nested in
#                      controller/node_modules, its root copy left where it was
#                      (what `npm install -w controller` did in #438)
#   NPM_INSTALL_FAIL   1 - `npm install <names>` exits 1 after its changes
#   NPM_INSTALL_FAIL_FOR  name - ... only when that name is among those installed
#   NPM_INSTALL_DISTURB   trigger=lockkey=ver;... - when `npm install` names
#                      <trigger>, it also sets that lockfile entry (copied from
#                      the root copy of the same name when new) to <ver>: npm
#                      re-resolving the whole tree, moving what it was not asked to
#   NPM_AUDIT_FIX_MOVES  lockkey=ver;... - `npm audit fix` sets those lockfile
#                      entries (copied from the root copy of the same name when
#                      new), as its own re-resolution of the tree would
#   NPM_CALLS          file every invocation is appended to
#   NPM_UPDATE_MOVES   lockkey=ver;... - `npm update` sets those lockfile entries
#                      (added when new), the way it can re-place other copies
# `npm ci` and a bare `npm install` change
# nothing: npm update cannot move an exact pin, and the script itself puts the
# files back before it runs npm ci.
cat > "$STUB_DIR/npm" <<'NPMSTUB'
#!/usr/bin/env bash
set -uo pipefail
echo "$*" >> "${NPM_CALLS:-/dev/null}"

jq_in_place() { # jq_in_place <file> <filter> [jq args...]
  local file="$1" filter="$2" tmp; shift 2
  tmp=$(mktemp)
  jq "$@" "$filter" "$file" > "$tmp" && mv "$tmp" "$file"
}

case "$1" in
  outdated) out="${NPM_OUTDATED:-}"; [ -n "$out" ] || out='{}'
    printf '%s\n' "$out"; [ "$out" = '{}' ] || exit 1 ;;
  audit)
    if [ "${2:-}" = fix ]; then
      IFS=';' read -ra fixes <<< "${NPM_AUDIT_FIX_MOVES:-}"
      for m in ${fixes[@]+"${fixes[@]}"}; do
        [ -n "$m" ] || continue
        key="${m%=*}"; ver="${m##*=}"
        jq_in_place package-lock.json '.packages[$k] = ((.packages[$k] // .packages["node_modules/" + ($k | sub(".*node_modules/"; ""))]) + {version: $v})' \
          --arg k "$key" --arg v "$ver"
      done
      exit 0
    fi
    echo '{"metadata":{"vulnerabilities":{"info":0,"low":0,"moderate":0,"high":0,"critical":0,"total":0}}}' ;;
  ls)
    # NPM_LS_EMPTY_AFTER_INSTALL=1: `npm ls` prints nothing while the last
    # tree-changing call was an install, as if npm left node_modules unreadable.
    if [ "${NPM_LS_EMPTY_AFTER_INSTALL:-}" = 1 ] \
      && grep -E '^(install|update|ci|audit fix)' "${NPM_CALLS:-/dev/null}" | tail -n 1 | grep -q '^install'; then
      exit 1
    fi
    # NPM_LS_ERROR_AFTER_INSTALL=1: the same, but npm prints an error document
    # and no tree, as a failed `npm ls --json` does.
    if [ "${NPM_LS_ERROR_AFTER_INSTALL:-}" = 1 ] \
      && grep -E '^(install|update|ci|audit fix)' "${NPM_CALLS:-/dev/null}" | tail -n 1 | grep -q '^install'; then
      echo '{"error":{"code":"ELOCKVERIFY","summary":"lockfile and node_modules disagree"}}'
      exit 1
    fi
    echo '{"dependencies":{}}' ;;
  update)
    IFS=';' read -ra ups <<< "${NPM_UPDATE_MOVES:-}"
    for m in ${ups[@]+"${ups[@]}"}; do
      [ -n "$m" ] || continue
      key="${m%=*}"; ver="${m##*=}"
      jq_in_place package-lock.json '.packages[$k] = ((.packages[$k] // {dev: true}) + {version: $v})' --arg k "$key" --arg v "$ver"
    done
    exit 0 ;;
  ci) exit 0 ;;
  view)
    spec="$2"
    views="${NPM_VIEW_VERSIONS:-}"; [ -n "$views" ] || views='{}'
    answer=$(jq -c --arg s "$spec" '.[$s] // empty' <<< "$views")
    if [ -n "$answer" ]; then echo "$answer"; exit 0; fi
    printf '{"error":{"code":"E404","summary":"No match found for version %s","detail":""}}\n' "${spec##*@}"
    exit 1 ;;
  install)
    shift
    named=()
    for a in "$@"; do case "$a" in -*) ;; *) named+=("$a") ;; esac; done
    [ "${#named[@]}" -gt 0 ] || exit 0
    IFS=';' read -ra moves <<< "${NPM_INSTALL_MOVES:-}"
    for m in ${moves[@]+"${moves[@]}"}; do
      [ -n "$m" ] || continue
      name="${m%%=*}"; ver="${m#*=}"
      # Only the packages this install names move.
      printf '%s\n' "${named[@]}" | grep -qxF -- "$name@$ver" || continue
      if [ "$name" = "${NPM_INSTALL_SPLIT:-}" ]; then
        jq_in_place package-lock.json '.packages["controller/node_modules/" + $n] = (.packages["node_modules/" + $n] + {version: $v})' \
          --arg n "$name" --arg v "$ver"
      else
        jq_in_place package-lock.json 'if .packages["node_modules/" + $n] then .packages["node_modules/" + $n].version = $v else . end' \
          --arg n "$name" --arg v "$ver"
      fi
      jq_in_place package.json '.dependencies[$n] = "^" + $v' --arg n "$name" --arg v "$ver"
      jq_in_place package-lock.json '.packages[""].dependencies[$n] = "^" + $v' --arg n "$name" --arg v "$ver"
      moved_map=$(jq -c --arg n "$name" --arg v "$ver" '. + {($n): $v}' <<< "${moved_map:-{\}}")
    done
    # A real install writes each new version's own entry, peers included: every
    # copy it moved now peers the other moved packages at their new versions,
    # the way the real releases of an exact-peer pair declare each other.
    if [ -n "${moved_map:-}" ]; then
      jq_in_place package-lock.json '.packages |= with_entries(
          ((.key | capture("node_modules/(?<n>(@[^/]+/)?[^/]+)$") | .n)? // null) as $n
          | if $n and $m[$n] == .value.version and .value.peerDependencies then
              .value.peerDependencies |= with_entries(if $m[.key] then .value = $m[.key] else . end)
            else . end)' --argjson m "$moved_map"
    fi
    IFS=';' read -ra disturbs <<< "${NPM_INSTALL_DISTURB:-}"
    for m in ${disturbs[@]+"${disturbs[@]}"}; do
      [ -n "$m" ] || continue
      trigger="${m%%=*}"; rest="${m#*=}"; key="${rest%=*}"; ver="${rest##*=}"
      printf '%s\n' "${named[@]}" | grep -q -- "^${trigger}@" || continue
      jq_in_place package-lock.json '.packages[$k] = ((.packages[$k] // .packages["node_modules/" + ($k | sub(".*node_modules/"; ""))]) + {version: $v})' \
        --arg k "$key" --arg v "$ver"
    done
    [ "${NPM_INSTALL_FAIL:-}" != 1 ] || { echo "npm error code ERESOLVE" >&2; exit 1; }
    if [ -n "${NPM_INSTALL_FAIL_FOR:-}" ] && printf '%s\n' "${named[@]}" | grep -q -- "^${NPM_INSTALL_FAIL_FOR}@"; then
      echo "npm error code ERESOLVE" >&2; exit 1
    fi ;;
  *) echo "npm stub: unhandled: $*" >&2; exit 99 ;;
esac
NPMSTUB
chmod +x "$STUB_DIR/npm"

# --- fixture -----------------------------------------------------------------
# The root workspace with one member, `controller`, declaring vitest and
# @vitest/coverage-v8 ^5.0.0; both installed (hoisted) at 5.0.3, each
# exact-peering the other - pewpew as #438 found it.
make_fixture() { # make_fixture <dir>
  local d="$1"
  mkdir -p "$d/.github" "$d/controller"
  cat > "$d/.github/dependency-update.json" <<'JSON'
{ "projects": [ { "path": ".", "validate": "true" } ] }
JSON
  cat > "$d/package.json" <<'JSON'
{
  "name": "fixture",
  "private": true,
  "workspaces": ["./controller"]
}
JSON
  cat > "$d/controller/package.json" <<'JSON'
{
  "name": "@fs/ppaas-controller",
  "version": "1.0.0",
  "devDependencies": {
    "@vitest/coverage-v8": "^5.0.0",
    "vitest": "^5.0.0"
  }
}
JSON
  jq -n '{
    name: "fixture", lockfileVersion: 3, requires: true,
    packages: {
      "": {name: "fixture", workspaces: ["./controller"]},
      "controller": {name: "@fs/ppaas-controller", version: "1.0.0",
                     devDependencies: {"@vitest/coverage-v8": "^5.0.0", vitest: "^5.0.0"}},
      "node_modules/@fs/ppaas-controller": {resolved: "controller", link: true},
      "node_modules/vitest": {version: "5.0.3", dev: true,
                              peerDependencies: {"@vitest/coverage-v8": "5.0.3"},
                              peerDependenciesMeta: {"@vitest/coverage-v8": {optional: true}}},
      "node_modules/@vitest/coverage-v8": {version: "5.0.3", dev: true,
                                           peerDependencies: {vitest: "5.0.3"}}
    }
  }' > "$d/package-lock.json"
  ( cd "$d" && git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm fixture )
}

# run_script <dir> [--dry-run] -> prints the exit code; output in <dir>.out/
run_script() {
  local d="$1"; shift
  mkdir -p "$d.out"
  ( cd "$d" && PATH="$STUB_DIR:$PATH" NPM_CALLS="$d.out/calls.txt" \
      PR_BODY_FILE="$d.out/body.md" REPORT_FILE="$d.out/report.json" \
      node "$SCRIPT" --project . "$@" > "$d.out/stdout.txt" 2> "$d.out/stderr.txt" )
  echo $?
}
lockver() { jq -r --arg k "$2" '.packages[$k].version // "absent"' "$1/package-lock.json"; }
field()   { jq -r "$2" "$1.out/report.json"; }

PAIR_OUTDATED=$(jq -cn --arg r "$ROOT_WORK" '{
  vitest: {current: "5.0.3", wanted: "5.0.5", latest: "5.0.5", location: "\($r)/WS/node_modules/vitest"},
  "@vitest/coverage-v8": {current: "5.0.3", wanted: "5.0.5", latest: "5.0.5", location: "\($r)/WS/node_modules/@vitest/coverage-v8"}
}')
# What npm's semver says: the exact peers admit only 5.0.3; the workspace's
# own ^5.0.0 admits 5.0.5.
PAIR_VIEW='{"vitest@5.0.3":"5.0.3","@vitest/coverage-v8@5.0.3":"5.0.3",
            "vitest@^5.0.0":["5.0.3","5.0.4","5.0.5"],"@vitest/coverage-v8@^5.0.0":["5.0.3","5.0.4","5.0.5"]}'
outdated_for() { printf '%s' "${PAIR_OUTDATED//"$ROOT_WORK/WS"/$1}"; }

echo
echo "case 1: two planned packages pin each other -> installed together at the root, manifests put back"
D="$ROOT_WORK/c1"; make_fixture "$D"
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" run_script "$D")
check "pair: exit 0" "0" "$rc"
check "pair: vitest moved" "5.0.5" "$(lockver "$D" node_modules/vitest)"
check "pair: coverage-v8 moved" "5.0.5" "$(lockver "$D" node_modules/@vitest/coverage-v8)"
check "pair: no nested copy" "absent" "$(lockver "$D" controller/node_modules/@vitest/coverage-v8)"
has   "pair: npm update was tried first" "update --ignore-scripts vitest @vitest/coverage-v8" "$D.out/calls.txt"
has   "pair: installed together at their exact wanted versions" "install --ignore-scripts vitest@5.0.5 @vitest/coverage-v8@5.0.5" "$D.out/calls.txt"
lacks "pair: not installed into the workspace (-w splits them)" " -w " "$D.out/calls.txt"
lacks "pair: no npm update retry - the install is what moves them" "Running npm update again" "$D.out/stdout.txt"
( cd "$D" && git diff --quiet -- package.json controller/package.json ) && ok "pair: every package.json byte-identical" \
  || bad "pair: every package.json byte-identical" "$(cd "$D" && git diff -- package.json controller/package.json)"
check "pair: the lockfile root entry is put back" '{"name":"fixture","workspaces":["./controller"]}' "$(jq -cS '.packages[""]' "$D/package-lock.json")"
has   "pair: both are ordinary updates" "| \`vitest\` | 5.0.3 | 5.0.5 | workspace |" "$D.out/body.md"
has   "pair: coverage-v8 is an ordinary update" "| \`@vitest/coverage-v8\` | 5.0.3 | 5.0.5 | workspace |" "$D.out/body.md"
lacks "pair: nothing held back" "Held back by a dependent" "$D.out/body.md"
check "pair: report has no held rows" "0" "$(field "$D" '.heldByRange | length')"
check "pair: report counts both updates" "2" "$(field "$D" '.updated | length')"
check "pair: vitest peers the new coverage-v8" "5.0.5" \
  "$(jq -r '.packages["node_modules/vitest"].peerDependencies["@vitest/coverage-v8"]' "$D/package-lock.json")"
check "pair: coverage-v8 peers the new vitest" "5.0.5" \
  "$(jq -r '.packages["node_modules/@vitest/coverage-v8"].peerDependencies.vitest' "$D/package-lock.json")"

echo
echo "case 2: the install splits the pair (vitest hoisted, coverage-v8 nested) -> undone, both held with the reason"
D="$ROOT_WORK/c2"; make_fixture "$D"
LOCK_BEFORE=$(cat "$D/package-lock.json")
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" NPM_INSTALL_SPLIT="@vitest/coverage-v8" run_script "$D")
check "split: exit 0 (the pass is an improvement, not a condition)" "0" "$rc"
check "split: lockfile put back byte for byte" "$LOCK_BEFORE" "$(cat "$D/package-lock.json")"
( cd "$D" && git diff --quiet ) && ok "split: tree clean" || bad "split: tree clean" "$(cd "$D" && git diff --stat)"
has   "split: node_modules re-synced after the undo" "ci --ignore-scripts" "$D.out/calls.txt"
has   "split: the log says why it was undone" "it split the packages that pin each other" "$D.out/stdout.txt"
has   "split: the log names the root copy left behind" "node_modules/@vitest/coverage-v8 is 5.0.3, not 5.0.5" "$D.out/stdout.txt"
check "split: report holds both" "@vitest/coverage-v8,vitest" "$(field "$D" '[.heldByRange[].name] | sort | join(",")')"
check "split: vitest is held by its partner's exact pin" "@vitest/coverage-v8 5.0.3" \
  "$(field "$D" '.heldByRange[] | select(.name=="vitest") | .blockedBy | map("\(.name) \(.range)") | join(",")')"
check "split: coverage-v8 is held by its partner's exact pin" "vitest 5.0.3" \
  "$(field "$D" '.heldByRange[] | select(.name=="@vitest/coverage-v8") | .blockedBy | map("\(.name) \(.range)") | join(",")')"
check "split: the report says the move together was undone, and why" "true" \
  "$(field "$D" '[.heldByRange[].undone | test("split the packages that pin each other")] | all')"
check "split: the workspace's own range is not named as a holder" "0" \
  "$(field "$D" '[.heldByRange[].blockedBy[] | select(.name=="@fs/ppaas-controller")] | length')"
has   "split: its own PR body heading" "#### Held back by a dependent's range (2)" "$D.out/body.md"
has   "split: vitest's row names the pin and the undo" "| \`vitest\` | 5.0.3 | 5.0.5 | workspace | \`@vitest/coverage-v8\` (\`5.0.3\`); moving them together was undone: it split the packages that pin each other:" "$D.out/body.md"
has   "split: coverage-v8's row too" "| \`@vitest/coverage-v8\` | 5.0.3 | 5.0.5 | workspace | \`vitest\` (\`5.0.3\`); moving them together was undone:" "$D.out/body.md"
has   "split: In-range says nothing moved" "None of the planned updates moved - see **Held back by a dependent's range** below." "$D.out/body.md"

echo
echo "case 3: installing the pair together fails -> undone, both held, each naming the other"
D="$ROOT_WORK/c3"; make_fixture "$D"
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" NPM_INSTALL_FAIL=1 run_script "$D")
check "install fails: exit 0" "0" "$rc"
( cd "$D" && git diff --quiet ) && ok "install fails: tree clean" || bad "install fails: tree clean" "$(cd "$D" && git diff --stat)"
check "install fails: report holds both" "2" "$(field "$D" '.heldByRange | length')"
check "install fails: the reason is npm's exit" "npm exited 1" "$(field "$D" '.heldByRange[0].undone')"
check "install fails: no bare re-derive install after a failure" "0" "$(grep -cx 'install --ignore-scripts' "$D.out/calls.txt")"
has   "install fails: listed in the PR body" "moving them together was undone: npm exited 1" "$D.out/body.md"

echo
echo "case 4: a one-way pin is not a pair -> no install, held and named"
# coverage-v8 pins vitest exactly, but vitest's own peer range admits the new
# coverage-v8, so installing both would not be what frees them.
D="$ROOT_WORK/c4"; make_fixture "$D"
jq '.packages["node_modules/vitest"].peerDependencies["@vitest/coverage-v8"] = "^5.0.0"' "$D/package-lock.json" > "$D/lock.tmp" \
  && mv "$D/lock.tmp" "$D/package-lock.json" && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam one-way )
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" run_script "$D")
check "one-way: exit 0" "0" "$rc"
lacks "one-way: no npm install" "install " "$D.out/calls.txt"
check "one-way: vitest held by coverage-v8" "@vitest/coverage-v8 5.0.3" \
  "$(field "$D" '.heldByRange[] | select(.name=="vitest") | .blockedBy | map("\(.name) \(.range)") | join(",")')"
check "one-way: nothing claims an undone move" "0" "$(field "$D" '[.heldByRange[] | select(has("undone"))] | length')"

echo
echo "case 5: dry run -> reports the plan, runs nothing that writes"
D="$ROOT_WORK/c5"; make_fixture "$D"
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" run_script "$D" --dry-run)
check "dry run: exit 0" "0" "$rc"
lacks "dry run: no npm update" "update " "$D.out/calls.txt"
lacks "dry run: no npm install" "install " "$D.out/calls.txt"
check "dry run: reports the plan" "2" "$(field "$D" '.updated | length')"

echo
echo "case 6: a nested copy already at the wanted version, with no partner beside it -> not a split"
# node_modules/some-plugin/node_modules/vitest@5.0.5 finds the hoisted
# @vitest/coverage-v8 through Node's lookup, which is where it will be.
D="$ROOT_WORK/c6"; make_fixture "$D"
jq '.packages["node_modules/some-plugin"] = {version: "1.0.0", dev: true, dependencies: {vitest: "5.0.5"}}
    | .packages["node_modules/some-plugin/node_modules/vitest"] = {version: "5.0.5", dev: true}' \
  "$D/package-lock.json" > "$D/lock.tmp" && mv "$D/lock.tmp" "$D/package-lock.json" \
  && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam nested )
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" run_script "$D")
check "nested: exit 0" "0" "$rc"
check "nested: vitest moved" "5.0.5" "$(lockver "$D" node_modules/vitest)"
check "nested: coverage-v8 moved" "5.0.5" "$(lockver "$D" node_modules/@vitest/coverage-v8)"
lacks "nested: not reported as a split" "it split the packages that pin each other" "$D.out/stdout.txt"
check "nested: nothing held" "0" "$(field "$D" '.heldByRange | length')"

echo
echo "case 7: two unrelated pairs -> one install each; one failing does not undo the other"
D="$ROOT_WORK/c7"; make_fixture "$D"
jq '.packages.controller.devDependencies += {foo: "^1.0.0", bar: "^1.0.0"}
    | .packages["node_modules/foo"] = {version: "1.0.0", dev: true, peerDependencies: {bar: "1.0.0"}}
    | .packages["node_modules/bar"] = {version: "1.0.0", dev: true, peerDependencies: {foo: "1.0.0"}}' \
  "$D/package-lock.json" > "$D/lock.tmp" && mv "$D/lock.tmp" "$D/package-lock.json"
jq '.devDependencies += {foo: "^1.0.0", bar: "^1.0.0"}' "$D/controller/package.json" > "$D/pkg.tmp" \
  && mv "$D/pkg.tmp" "$D/controller/package.json" \
  && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam two-pairs )
TWO_OUTDATED=$(jq -c --arg d "$D" '. + {
  foo: {current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", location: "\($d)/node_modules/foo"},
  bar: {current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", location: "\($d)/node_modules/bar"}}' <<< "$(outdated_for "$D")")
TWO_VIEW=$(jq -c '. + {"foo@1.0.0":"1.0.0","bar@1.0.0":"1.0.0","foo@^1.0.0":["1.0.0","1.0.1"],"bar@^1.0.0":["1.0.0","1.0.1"]}' <<< "$PAIR_VIEW")
rc=$(NPM_OUTDATED="$TWO_OUTDATED" NPM_VIEW_VERSIONS="$TWO_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5;foo=1.0.1;bar=1.0.1" NPM_INSTALL_FAIL_FOR=foo run_script "$D")
check "two pairs: exit 0" "0" "$rc"
check "two pairs: one install per pair" "2" "$(grep -c '^install --ignore-scripts [^ ]*@' "$D.out/calls.txt")"
has   "two pairs: the vitest pair installed on its own" "install --ignore-scripts vitest@5.0.5 @vitest/coverage-v8@5.0.5" "$D.out/calls.txt"
check "two pairs: vitest moved despite the other pair failing" "5.0.5" "$(lockver "$D" node_modules/vitest)"
check "two pairs: coverage-v8 moved too" "5.0.5" "$(lockver "$D" node_modules/@vitest/coverage-v8)"
check "two pairs: foo/bar held, with the reason" "bar:npm exited 1,foo:npm exited 1" \
  "$(field "$D" '[.heldByRange[] | "\(.name):\(.undone)"] | sort | join(",")')"

echo
echo "case 8: a later pair's install splits a pair that already stood -> the later pass is undone, the earlier pair kept"
D="$ROOT_WORK/c8"; make_fixture "$D"
jq '.packages.controller.devDependencies += {foo: "^1.0.0", bar: "^1.0.0"}
    | .packages["node_modules/foo"] = {version: "1.0.0", dev: true, peerDependencies: {bar: "1.0.0"}}
    | .packages["node_modules/bar"] = {version: "1.0.0", dev: true, peerDependencies: {foo: "1.0.0"}}' \
  "$D/package-lock.json" > "$D/lock.tmp" && mv "$D/lock.tmp" "$D/package-lock.json"
jq '.devDependencies += {foo: "^1.0.0", bar: "^1.0.0"}' "$D/controller/package.json" > "$D/pkg.tmp" \
  && mv "$D/pkg.tmp" "$D/controller/package.json" \
  && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam two-pairs )
TWO_OUTDATED=$(jq -c --arg d "$D" '. + {
  foo: {current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", location: "\($d)/node_modules/foo"},
  bar: {current: "1.0.0", wanted: "1.0.1", latest: "1.0.1", location: "\($d)/node_modules/bar"}}' <<< "$(outdated_for "$D")")
rc=$(NPM_OUTDATED="$TWO_OUTDATED" NPM_VIEW_VERSIONS="$TWO_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5;foo=1.0.1;bar=1.0.1" \
     NPM_INSTALL_DISTURB="foo=controller/node_modules/@vitest/coverage-v8=5.0.5;foo=node_modules/@vitest/coverage-v8=5.0.3" run_script "$D")
check "re-split: exit 0" "0" "$rc"
check "re-split: vitest kept from the pass that stood" "5.0.5" "$(lockver "$D" node_modules/vitest)"
check "re-split: coverage-v8 kept at the root" "5.0.5" "$(lockver "$D" node_modules/@vitest/coverage-v8)"
check "re-split: no nested coverage-v8 shipped" "absent" "$(lockver "$D" controller/node_modules/@vitest/coverage-v8)"
check "re-split: foo/bar held, naming the pair they split" "bar,foo" \
  "$(field "$D" '[.heldByRange[] | select(.undone | test("node_modules/@vitest/coverage-v8 is 5.0.3")) | .name] | sort | join(",")')"
check "re-split: the vitest pair is not held" "0" "$(field "$D" '[.heldByRange[] | select(.name | test("vitest"))] | length')"

echo
echo "case 9: a nested copy at the wanted version already beside an old partner -> not this run's split, the pair moves"
D="$ROOT_WORK/c9"; make_fixture "$D"
jq '.packages["node_modules/some-plugin"] = {version: "1.0.0", dev: true, dependencies: {vitest: "5.0.5", "@vitest/coverage-v8": "5.0.3"}}
    | .packages["node_modules/some-plugin/node_modules/vitest"] = {version: "5.0.5", dev: true}
    | .packages["node_modules/some-plugin/node_modules/@vitest/coverage-v8"] = {version: "5.0.3", dev: true}' \
  "$D/package-lock.json" > "$D/lock.tmp" && mv "$D/lock.tmp" "$D/package-lock.json" \
  && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam pre-existing )
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" run_script "$D")
check "pre-existing: exit 0" "0" "$rc"
check "pre-existing: vitest moved" "5.0.5" "$(lockver "$D" node_modules/vitest)"
check "pre-existing: coverage-v8 moved" "5.0.5" "$(lockver "$D" node_modules/@vitest/coverage-v8)"
lacks "pre-existing: not reported as a split" "it split the packages that pin each other" "$D.out/stdout.txt"
check "pre-existing: nothing held" "0" "$(field "$D" '.heldByRange | length')"

echo
echo "case 10: a member whose partner cannot be installed with it (an alias) -> not installed alone, and the log says so"
D="$ROOT_WORK/c10"; make_fixture "$D"
jq '.packages["node_modules/@vitest/coverage-v8"].name = "real-coverage"' "$D/package-lock.json" > "$D/lock.tmp" \
  && mv "$D/lock.tmp" "$D/package-lock.json" && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam alias )
ALIAS_VIEW=$(jq -c '. + {"real-coverage@5.0.3":"5.0.3","real-coverage@^5.0.0":["5.0.3","5.0.4","5.0.5"]}' <<< "$PAIR_VIEW")
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$ALIAS_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" run_script "$D")
check "lone: exit 0" "0" "$rc"
lacks "lone: no npm install" "install " "$D.out/calls.txt"
has   "lone: the log names it and its partner" "::warning::vitest pins each other with @vitest/coverage-v8" "$D.out/stdout.txt"
check "lone: both held" "2" "$(field "$D" '.heldByRange | length')"
check "lone: the report says why it was not tried" \
  "its partner @vitest/coverage-v8 could not be installed with it (moved already, an alias, or an unusable version)" \
  "$(field "$D" '.heldByRange[] | select(.name=="vitest") | .notTried')"
check "lone: nothing claims an undone move" "0" "$(field "$D" '[.heldByRange[] | select(has("undone"))] | length')"
has   "lone: its PR body row says the move together was not tried" "| \`vitest\` | 5.0.3 | 5.0.5 | workspace | \`@vitest/coverage-v8\` (\`5.0.3\`); moving them together was not tried: its partner @vitest/coverage-v8 could not be installed with it" "$D.out/body.md"

echo
echo "case 11: npm audit fix splits a pair that was moved together -> audit fix reverted, the pair kept"
D="$ROOT_WORK/c11"; make_fixture "$D"
jq '.packages["node_modules/minimist"] = {version: "1.2.5", dev: true}' "$D/package-lock.json" > "$D/lock.tmp" \
  && mv "$D/lock.tmp" "$D/package-lock.json" && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam minimist )
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" \
     NPM_AUDIT_FIX_MOVES="node_modules/minimist=1.2.8;controller/node_modules/@vitest/coverage-v8=5.0.5;node_modules/@vitest/coverage-v8=5.0.3" run_script "$D")
check "audit re-split: exit 0" "0" "$rc"
check "audit re-split: vitest kept" "5.0.5" "$(lockver "$D" node_modules/vitest)"
check "audit re-split: coverage-v8 kept at the root" "5.0.5" "$(lockver "$D" node_modules/@vitest/coverage-v8)"
check "audit re-split: no nested coverage-v8 shipped" "absent" "$(lockver "$D" controller/node_modules/@vitest/coverage-v8)"
check "audit re-split: the rest of audit fix went too" "1.2.5" "$(lockver "$D" node_modules/minimist)"
check "audit re-split: the report says why" "1" "$(field "$D" '.auditFixHeldBack.splits | length')"
has   "audit re-split: the log says why" "npm audit fix reverted: it split packages that pin each other." "$D.out/stdout.txt"
has   "audit re-split: the PR body says so" "or without splitting packages moved together above, so it was reverted in full:" "$D.out/body.md"
has   "audit re-split: the PR body names the split" "- it split the packages that pin each other: node_modules/@vitest/coverage-v8 is 5.0.3, not 5.0.5" "$D.out/body.md"
check "audit re-split: both still reported as updates" "2" "$(field "$D" '.updated | length')"

echo
echo "case 12: npm audit fix leaves the pair alone -> its changes are kept"
D="$ROOT_WORK/c12"; make_fixture "$D"
jq '.packages["node_modules/minimist"] = {version: "1.2.5", dev: true}' "$D/package-lock.json" > "$D/lock.tmp" \
  && mv "$D/lock.tmp" "$D/package-lock.json" && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam minimist )
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" NPM_AUDIT_FIX_MOVES="node_modules/minimist=1.2.8" run_script "$D")
check "audit kept: exit 0" "0" "$rc"
check "audit kept: its change stays" "1.2.8" "$(lockver "$D" node_modules/minimist)"
check "audit kept: the pair stays moved" "5.0.5" "$(lockver "$D" node_modules/@vitest/coverage-v8)"
check "audit kept: not held back" "null" "$(field "$D" '.auditFixHeldBack')"
lacks "audit kept: no reverted section" "was reverted" "$D.out/body.md"

echo
echo "case 13: npm ls has no usable output after the install -> the pass is undone, not the run"
D="$ROOT_WORK/c13"; make_fixture "$D"
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" NPM_LS_EMPTY_AFTER_INSTALL=1 run_script "$D")
check "unreadable: exit 0" "0" "$rc"
( cd "$D" && git diff --quiet ) && ok "unreadable: tree clean" || bad "unreadable: tree clean" "$(cd "$D" && git diff --stat)"
has   "unreadable: node_modules re-synced after the undo" "ci --ignore-scripts" "$D.out/calls.txt"
check "unreadable: the reason says it could not be checked" "true" \
  "$(field "$D" '[.heldByRange[].undone | startswith("it could not be checked:")] | all')"
check "unreadable: report holds both" "2" "$(field "$D" '.heldByRange | length')"

echo
echo "case 14: npm outdated lists a moving nested copy before the root copy -> the root copy is planned, the pair still moves"
D="$ROOT_WORK/c14"; make_fixture "$D"
jq '.packages["controller/node_modules/vitest"] = {version: "5.0.1", dev: true}' "$D/package-lock.json" > "$D/lock.tmp" \
  && mv "$D/lock.tmp" "$D/package-lock.json" && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam nested-first )
NESTED_FIRST=$(jq -c --arg d "$D" '.vitest = [
  {current: "5.0.1", wanted: "5.0.2", latest: "5.0.5", location: "\($d)/controller/node_modules/vitest"},
  .vitest]' <<< "$(outdated_for "$D")")
rc=$(NPM_OUTDATED="$NESTED_FIRST" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" run_script "$D")
check "nested first: exit 0" "0" "$rc"
has   "nested first: installed together" "install --ignore-scripts vitest@5.0.5 @vitest/coverage-v8@5.0.5" "$D.out/calls.txt"
check "nested first: root vitest moved" "5.0.5" "$(lockver "$D" node_modules/vitest)"
check "nested first: reported from the root copy" "5.0.3 5.0.5" "$(field "$D" '.updated[] | select(.name=="vitest") | "\(.from) \(.to)"')"

echo
echo "case 15: npm update itself nests a wanted-version copy beside an old partner -> judged as this run's split, not excused"
D="$ROOT_WORK/c15"; make_fixture "$D"
jq '.packages["node_modules/some-plugin"] = {version: "1.0.0", dev: true}' "$D/package-lock.json" > "$D/lock.tmp" \
  && mv "$D/lock.tmp" "$D/package-lock.json" && ( cd "$D" && git -c user.email=t@t -c user.name=t commit -qam plugin )
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" \
     NPM_UPDATE_MOVES="node_modules/some-plugin/node_modules/vitest=5.0.5;node_modules/some-plugin/node_modules/@vitest/coverage-v8=5.0.3" run_script "$D")
check "update split: exit 0" "0" "$rc"
has   "update split: reported as a split" "node_modules/some-plugin/node_modules/vitest finds @vitest/coverage-v8 5.0.3" "$D.out/stdout.txt"
check "update split: the pair is held, with the reason" "2" "$(field "$D" '[.heldByRange[] | select(.undone | test("split the packages"))] | length')"

echo
echo "case 16: npm ls prints only an error after the install -> not read as an empty tree; the pass is undone"
D="$ROOT_WORK/c16"; make_fixture "$D"
rc=$(NPM_OUTDATED="$(outdated_for "$D")" NPM_VIEW_VERSIONS="$PAIR_VIEW" \
     NPM_INSTALL_MOVES="vitest=5.0.5;@vitest/coverage-v8=5.0.5" NPM_LS_ERROR_AFTER_INSTALL=1 run_script "$D")
check "ls error: exit 0" "0" "$rc"
( cd "$D" && git diff --quiet ) && ok "ls error: tree clean" || bad "ls error: tree clean" "$(cd "$D" && git diff --stat)"
has   "ls error: node_modules re-synced after the undo" "ci --ignore-scripts" "$D.out/calls.txt"
check "ls error: the reason names the missing tree" "true" \
  "$(field "$D" '[.heldByRange[].undone | startswith("it could not be checked: npm ls produced no dependency tree")] | all')"
check "ls error: report holds both" "2" "$(field "$D" '.heldByRange | length')"

# --- dep-publish.sh ----------------------------------------------------------
# Only its HAS_UPDATES != true branch, which exits before any git or gh call.
PUBLISH="$REPO_ROOT/.github/scripts/dep-publish.sh"
HELD_HEADING="#### Held back by a dependent's range"
HELD_BODY="$HELD_HEADING (1)

| Package | Stays at | Its range allows | Type | Held by |
|---|---|---|---|---|
| \`vitest\` | 5.0.3 | 5.0.5 | workspace | \`@vitest/coverage-v8\` (\`5.0.3\`) |"
# run_publish <dir> <held count> <body> -> prints the exit code; summary in <dir>/summary.md
run_publish() {
  local d="$1"; mkdir -p "$d"
  printf '%s\n' "$3" > "$d/body.md"; : > "$d/summary.md"; : > "$d/output.txt"
  ( GITHUB_REPOSITORY=FamilySearch/example HAS_UPDATES=false MAJORS_COUNT=0 HELD_COUNT="$2" \
      PR_BODY_FILE="$d/body.md" GITHUB_STEP_SUMMARY="$d/summary.md" GITHUB_OUTPUT="$d/output.txt" \
      bash "$PUBLISH" > "$d/stdout.txt" 2>&1 )
  echo $?
}

echo
echo "case 17: publish, no lockfile change but something held -> no PR, the held tables reach the step summary"
D="$ROOT_WORK/p17"
rc=$(run_publish "$D" 1 "$HELD_BODY")
check "publish held: exit 0" "0" "$rc"
has   "publish held: says what was held" "some updates were held back. What held them, and why:" "$D/summary.md"
has   "publish held: the table is in the summary" "| \`vitest\` | 5.0.3 | 5.0.5 | workspace |" "$D/summary.md"
has   "publish held: no PR" "pr_number=" "$D/output.txt"

echo
echo "case 18: publish, nothing changed and nothing held -> nothing to do, no table"
D="$ROOT_WORK/p18"
rc=$(run_publish "$D" 0 "$HELD_BODY")
check "publish nothing: exit 0" "0" "$rc"
has   "publish nothing: says nothing to do" "nothing to do." "$D/summary.md"
lacks "publish nothing: no table" "| \`vitest\` |" "$D/summary.md"

echo
echo "case 19: publish, held with a reworded heading -> still summarised (keyed off the count, not the heading)"
D="$ROOT_WORK/p19"
rc=$(run_publish "$D" 1 "${HELD_BODY/"$HELD_HEADING"/#### Still waiting on a dependent}")
check "reworded: exit 0" "0" "$rc"
lacks "reworded: the body really has no Held back heading" "#### Held back" "$D/body.md"
has   "reworded: the table still reaches the summary" "| \`vitest\` | 5.0.3 | 5.0.5 | workspace |" "$D/summary.md"

echo
printf '%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
