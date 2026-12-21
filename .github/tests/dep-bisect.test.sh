#!/usr/bin/env bash
# End-to-end tests for .github/scripts/dep-bisect.mjs (PERF-4551; ported from
# bash under PERF-4677, when these cases were the oracle for the port).
#
# Why this exists: rule 6 of shared/dependency-update.md used to be this
# algorithm written in prose, and three rounds of review found a distinct
# defect in it almost every round - the standard defect taxonomy for an
# untested stateful loop. This harness runs the real script against a real
# throwaway git repo (real git init/diff/checkout/status), stubbing only
# `npm` and the validate command, so the restore/trial/split control flow is
# genuinely exercised rather than mocked away. The script's decisions are also
# unit-tested as functions, in dep-bisect.test.mjs beside this.
#
#   ./.github/tests/dep-bisect.test.sh
#   DEP_BISECT=<path to a copy> ./.github/tests/dep-bisect.test.sh
#
# DEP_BISECT runs the same cases against another copy of the script: the one
# staged from fs-eng/perfqa-update's fragment, or the dep-bisect.sh wrapper a
# repo with one calls (a .sh is run with bash, anything else with node).
# Nothing below depends on where it lives: the cases drive the CLI and read
# the report.
#
# The same file in fs-eng/perfqa-update, FamilySearch/pewpew and
# FamilySearch/active-monitoring: keep it that way, so a fix ports by copying.
#
# Requires: bash, git, jq, node. No test framework and no package.json.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$(realpath "${DEP_BISECT:-$REPO_ROOT/.github/scripts/dep-bisect.mjs}")"
[ -f "$SCRIPT" ] || { echo "no bisect script at $SCRIPT" >&2; exit 2; }
PASS=0; FAIL=0

ok()   { PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; [ $# -lt 2 ] || printf '       %s\n' "$2"; }
check(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected '$2', got '$3'"; fi; }
# Same two helpers the other harnesses carry. They were used below before they
# existed here: with no `set -e`, `has: command not found` left PASS/FAIL
# untouched and the suite still reported "failed 0", so the assertion silently
# did not run. If you add an assertion helper, add it here too.
has()  { if grep -qF -- "$2" "$3" 2>/dev/null; then ok "$1"; else bad "$1" "'$2' not found in $3"; fi; }
lacks(){ if grep -qF -- "$2" "$3" 2>/dev/null; then bad "$1" "'$2' unexpectedly found in $3"; else ok "$1"; fi; }

# Invoked as `node <path>` (or `bash <path>` for the wrapper), so the mode bit is irrelevant.
case "$SCRIPT" in
  *.sh) RUNNER=bash; bash -n "$SCRIPT" && ok "wrapper parses (bash -n)" || bad "wrapper parses (bash -n)" ;;
  *)    RUNNER=node; node --check "$SCRIPT" && ok "dep-bisect.mjs parses (node --check)" || bad "dep-bisect.mjs parses (node --check)" ;;
esac

# --- fake npm ----------------------------------------------------------------
ROOT_WORK="$(mktemp -d)"; trap '[ -n "${KEEP_WORK:-}" ] || rm -rf "$ROOT_WORK"' EXIT
STUB_DIR="$ROOT_WORK/bin"; mkdir -p "$STUB_DIR"

cat > "$STUB_DIR/npm" <<'NPMSTUB'
#!/usr/bin/env bash
set -uo pipefail
echo "$*" >> "${NPM_CALLS:-/dev/null}"

is_in_csv() {
  local needle="$1" csv="$2"
  local -a arr=()
  IFS=, read -ra arr <<< "$csv"
  local x
  # ${a[@]+"${a[@]}"} throughout this file, not "${a[@]}": these arrays are
  # split from env vars that are routinely empty, and bash before 4.4 - macOS
  # ships 3.2 - counts expanding an empty array under `set -u` as an unbound
  # variable. Without the guard the stub dies and every case fails locally.
  for x in ${arr[@]+"${arr[@]}"}; do [ "$x" = "$needle" ] && return 0; done
  return 1
}

bump_version() {
  local name="$1" ver="$2" key tmp
  key="node_modules/$name"
  tmp=$(mktemp)
  jq --arg k "$key" --arg v "$ver" \
    'if .packages[$k] then .packages[$k].version = $v else . end' \
    package-lock.json > "$tmp" && mv "$tmp" package-lock.json
  # NPM_PINS="name@ver>dep=spec;..." - <name> at <ver> depends on <dep> at
  # exactly <spec>, so the update that brings it moves <dep> there too, as
  # npm does (puppeteer-core 25.19.0 and @puppeteer/browsers 3.3.0, PERF-5018).
  local pins pin dep spec
  IFS=';' read -ra pins <<< "${NPM_PINS:-}"
  for pin in ${pins[@]+"${pins[@]}"}; do
    [ "${pin%%>*}" = "$name@$ver" ] || continue
    dep="${pin#*>}"; spec="${dep#*=}"; dep="${dep%%=*}"
    tmp=$(mktemp)
    jq --arg k "$key" --arg d "$dep" --arg s "$spec" \
      '.packages[$k].dependencies[$d] = $s | .packages["node_modules/" + $d].version = $s' \
      package-lock.json > "$tmp" && mv "$tmp" package-lock.json
  done
}

lookup_version() {
  local name="$1" pair
  IFS=';' read -ra pairs <<< "${NPM_VERSIONS:-}"
  for pair in ${pairs[@]+"${pairs[@]}"}; do
    [ "${pair%%=*}" = "$name" ] && { echo "${pair#*=}"; return 0; }
  done
}

fail_403_for() {
  local pkg="$1" base="${1##*/}"
  {
    echo "npm error code E403"
    # Real registry paths keep the scope in the directory and use the BARE name
    # after /-/ : /@fs/internal/-/internal-9.9.9.tgz. The stub used to build
    # /$pkg/-/$pkg-... for every name, so no test ever produced a scoped URL and
    # the extraction regex's inability to span a scope slash went unnoticed.
    echo "npm error 403 403 Forbidden - GET https://familysearch.jfrog.io/artifactory/api/npm/fs-npm-prod-virtual/$pkg/-/$base-9.9.9.tgz"
    # Optional trailing noise, so the curation path can be exercised above the
    # pipe buffer as well - the size at which the old grep -q chain misread it.
    echo "npm error 403 blocked by curation policy"
  } >&2
  exit 1
}

# What an install left in node_modules. Only ci/update/audit fix touch it -
# a jq edit of package-lock.json does not, which is what NPM_STRICT_SYNC below
# is able to catch.
snapshot_install() {
  [ -z "${NPM_INSTALLED_SNAPSHOT:-}" ] || cp package-lock.json "$NPM_INSTALLED_SNAPSHOT" 2>/dev/null || true
}

fail_eresolve_for() {
  local pkg="$1"
  {
    echo "npm error code ERESOLVE"
    echo "npm error ERESOLVE could not resolve"
    echo "npm error While resolving: $pkg"
  } >&2
  exit 1
}

case "${1:-}" in
  ci)
    [ -z "${NPM_CI_FAIL:-}" ] || { echo "npm error simulated ci failure" >&2; exit 1; }
    # NPM_CI_FAIL_ONCE_IF='<jq filter>' - refuse the first `npm ci` whose
    # lockfile the filter matches, as npm refuses one that is missing an entry.
    if [ -n "${NPM_CI_FAIL_ONCE_IF:-}" ] && [ ! -e "${NPM_CI_FAIL_ONCE_MARKER:?}" ] \
       && jq -e "$NPM_CI_FAIL_ONCE_IF" package-lock.json > /dev/null 2>&1; then
      : > "$NPM_CI_FAIL_ONCE_MARKER"
      # NPM_CI_FAIL_ONCE_NETWORK=1 - fail the same way a registry blip does.
      if [ -n "${NPM_CI_FAIL_ONCE_NETWORK:-}" ]; then
        echo "npm error code ETIMEDOUT" >&2
        echo "npm error network request to https://registry.npmjs.org/lodash failed, reason: ETIMEDOUT" >&2
        exit 1
      fi
      echo "npm error code EUSAGE" >&2
      echo "npm error \`npm ci\` can only install packages when your package.json and package-lock.json are in sync." >&2
      echo "npm error Missing: extract-zip@2.0.1 from lock file" >&2
      exit 1
    fi
    # NPM_CI_EXACT_PINS=1 - refuse a lockfile in which a dependency or peer
    # declared at an exact version resolves to another one, in npm's words
    # (PERF-5018). The pin resolves as npm resolves it: the nearest copy
    # walking up from the dependent's own node_modules through each ancestor's
    # to the root.
    if [ -n "${NPM_CI_EXACT_PINS:-}" ]; then
      invalid=$(jq -r '.packages as $p
        | [ $p | to_entries[] | .key as $at
            | ((.value.dependencies // {}) + (.value.peerDependencies // {})) | to_entries[]
            | select(.value | test("^[0-9]+\\.[0-9]+\\.[0-9]+$"))
            | .key as $n | .value as $spec
            | ((if $at == "" then [] else ($at | split("/node_modules/")) as $parts
                  | [range($parts | length; 0; -1) as $i
                     | ($parts[0:$i] | join("/node_modules/")) + "/node_modules/" + $n] end)
               + ["node_modules/" + $n]
               | map(select($p[.] != null)) | .[0]) as $k
            | select($k != null and $p[$k].version != $spec)
            | "\($n)@\($p[$k].version) does not satisfy \($n)@\($spec)" ] | .[0] // empty' package-lock.json)
      if [ -n "$invalid" ]; then
        echo "npm error code EUSAGE" >&2
        echo "npm error \`npm ci\` can only install packages when your package.json and package-lock.json are in sync." >&2
        echo "npm error Invalid: lock file's $invalid" >&2
        exit 1
      fi
    fi
    # NPM_CI_BLOCKED="name@ver;..." - curation refuses `npm ci` while the
    # lockfile still resolves any of these, with npm's real transcript: a notice
    # per blocked version and one 403 tarball line (PERF-4615, blocked base).
    blocked=()
    IFS=';' read -ra bpairs <<< "${NPM_CI_BLOCKED:-}"
    for bp in ${bpairs[@]+"${bpairs[@]}"}; do
      [ -n "$bp" ] || continue
      bn="${bp%@*}"; bv="${bp##*@}"
      [ "$(jq -r --arg k "node_modules/$bn" '.packages[$k].version // ""' package-lock.json)" = "$bv" ] && blocked+=("$bn@$bv")
    done
    if [ ${#blocked[@]} -gt 0 ]; then
      for bp in "${blocked[@]}"; do
        echo "npm notice package ${bp%@*}:${bp##*@} download was blocked by jfrog packages curation service due to the following policies violated {critical-CVE}."
      done
      bn="${blocked[0]%@*}"; bv="${blocked[0]##*@}"
      echo "npm error code E403" >&2
      echo "npm error 403 403 Forbidden - GET https://familysearch.jfrog.io/artifactory/api/npm/fs-npm-prod-virtual/$bn/-/${bn##*/}-$bv.tgz" >&2
      exit 1
    fi
    snapshot_install
    exit 0
    ;;
  update)
    shift
    names=()
    for a in "$@"; do
      case "$a" in
        --ignore-scripts) ;;
        *) names+=("$a") ;;
      esac
    done
    for n in ${names[@]+"${names[@]}"}; do
      is_in_csv "$n" "${NPM_403_PKGS:-}" && fail_403_for "$n"
      is_in_csv "$n" "${NPM_ERESOLVE_PKGS:-}" && fail_eresolve_for "$n"
    done
    for n in ${names[@]+"${names[@]}"}; do
      v=$(lookup_version "$n")
      [ -n "$v" ] || continue
      # NPM_UPDATE_HONORS_PINS=1 - as npm does, leave a name where it is while
      # a package this call does not move pins it exactly at its current
      # version: `npm update @next/env` alone moves nothing while next pins it
      # (PERF-4830, ppaas-controller#559).
      if [ -n "${NPM_UPDATE_HONORS_PINS:-}" ]; then
        pinners=$(jq -r --arg n "$n" '.packages[("node_modules/" + $n)].version as $cur
          | .packages | to_entries[]
          | select(.key | startswith("node_modules/"))
          | select(((.value.dependencies // {}) + (.value.optionalDependencies // {}) + (.value.peerDependencies // {}))[$n] == $cur)
          | .key | split("node_modules/") | last' package-lock.json)
        held=""
        for p in $pinners; do is_in_csv "$p" "$(IFS=,; echo "${names[*]}")" || held=1; done
        [ -z "$held" ] || continue
      fi
      bump_version "$n" "$v"
    done
    if [ -n "${NPM_TOUCH_MANIFEST:-}" ] && [ -f "$NPM_TOUCH_MANIFEST" ]; then
      echo "// touched by npm stub" >> "$NPM_TOUCH_MANIFEST"
    fi
    snapshot_install
    exit 0
    ;;
  audit)
    if [ "${2:-}" = "fix" ]; then
      [ -z "${NPM_AUDIT_MARKER:-}" ] || : > "$NPM_AUDIT_MARKER"
      IFS=';' read -ra moves <<< "${NPM_AUDIT_FIX_MOVES:-}"
      for pair in ${moves[@]+"${moves[@]}"}; do
        [ -n "$pair" ] || continue
        bump_version "${pair%%=*}" "${pair#*=}"
      done
      # NPM_AUDIT_FIX_DRAGS="trigger>name=ver;..." - audit fix moves <name> to
      # <ver> only in a trial that moved <trigger> (it is at its NPM_VERSIONS
      # version now): a remediation the trigger's update brings with it.
      IFS=';' read -ra drags <<< "${NPM_AUDIT_FIX_DRAGS:-}"
      for drag in ${drags[@]+"${drags[@]}"}; do
        [ -n "$drag" ] || continue
        trigger="${drag%%>*}"; pair="${drag#*>}"
        now=$(jq -r --arg k "node_modules/$trigger" '.packages[$k].version // ""' package-lock.json)
        [ "$now" = "$(lookup_version "$trigger")" ] && bump_version "${pair%%=*}" "${pair#*=}"
      done
      snapshot_install
      # A remediation npm cannot fetch: exit 1 like "vulnerabilities remain",
      # with a readable `npm audit --json` afterwards - but an `npm error` line.
      if [ -n "${NPM_AUDIT_FIX_E404:-}" ]; then
        echo "npm error code E404" >&2
        echo "npm error 404 Not Found - GET https://registry/transitive/-/transitive-1.0.2.tgz" >&2
        exit 1
      fi
      # A curation 403 during `npm audit fix` exits 1 and leaves `npm audit
      # --json` perfectly readable, which is what made the report probe alone
      # insufficient: it read "benign" while a remediation had been refused.
      # A FATAL resolution failure, optionally followed by enough trailing output
      # to overflow a pipe buffer. `grep -q` used to exit at the match, the
      # upstream grep took SIGPIPE, and pipefail turned the whole classification
      # into 141 -> install-error -> NOT held back.
      if [ -n "${NPM_AUDIT_FIX_ERESOLVE_FATAL:-}" ]; then
        echo "npm error code ERESOLVE" >&2
        echo "npm error ERESOLVE unable to resolve dependency tree" >&2
        # Many short lines, as npm actually prints. One enormous line would
        # instead exercise log_excerpt's argv limit - a different bug.
        if [ -n "${NPM_AUDIT_FIX_NOISE_KB:-}" ] && [ "$NPM_AUDIT_FIX_NOISE_KB" -gt 0 ]; then
          awk -v kb="$NPM_AUDIT_FIX_NOISE_KB" 'BEGIN{n=int(kb*1024/60); for(i=0;i<n;i++) print "npm notice audit remediation detail line padding padding"}' >&2
        fi
        exit 1
      fi
      # A routine peer-dependency warning. npm prints this on stderr and still
      # exits 1 when vulnerabilities remain - the normal state of most repos.
      # That combination used to classify as `eresolve` and hold back every
      # trial, so the bisect convicted nothing.
      [ -z "${NPM_AUDIT_FIX_ERESOLVE_WARN:-}" ] \
        || echo "npm warn ERESOLVE overriding peer dependency" >&2
      # Emitted BEFORE the 403 branch on purpose: that branch exits, so a stub
      # printing the warning after it could never produce the 403-plus-warning
      # combination case 27 asserts on - the case would pass while testing nothing.
      if [ -n "${NPM_AUDIT_FIX_403:-}" ]; then
        echo "npm notice package ${NPM_AUDIT_FIX_403}:9.9.9 download was blocked by jfrog packages curation service due to the following policies violated {critical-CVE}."
        echo "npm error code E403"
        echo "npm error 403 403 Forbidden - GET https://registry/${NPM_AUDIT_FIX_403}/-/${NPM_AUDIT_FIX_403}-9.9.9.tgz"
        # Padding AFTER the curation match, so the classifier sees an early match
        # followed by a large log - the shape that made `grep -q` close early and
        # the pipeline return 141. Before this, the 403 branch printed three
        # lines and exited, so case 31 fed the classifier ~250 bytes at both
        # kb=0 and kb=512 and could not fail against the pre-fix code.
        if [ -n "${NPM_AUDIT_FIX_NOISE_KB:-}" ] && [ "$NPM_AUDIT_FIX_NOISE_KB" -gt 0 ]; then
        awk -v kb="$NPM_AUDIT_FIX_NOISE_KB" 'BEGIN{n=int(kb*1024/60); for(i=0;i<n;i++) print "npm notice audit remediation detail line padding padding"}'
        fi
        exit 1
      fi
      exit "${NPM_AUDIT_FIX_RC:-0}"
    fi
    # Real `npm audit --json` prints its report AND exits 1 whenever any
    # vulnerability remains - the normal state of most repos. The stub used to
    # print {} and exit 0, so the health probe that reads this was never
    # exercised against npm's actual behaviour: a probe that inherited npm's
    # exit status looked fine here and could never pass in reality.
    [ -z "${NPM_AUDIT_BROKEN:-}" ] || { echo "npm error audit unavailable" >&2; exit 1; }
    total="${NPM_AUDIT_TOTAL:-1}"
    printf '{"metadata":{"vulnerabilities":{"total":%s,"critical":0,"high":%s,"moderate":0,"low":0,"info":0}}}' "$total" "$total"
    [ "$total" = "0" ] && exit 0 || exit 1
    ;;
  ls)
    shift
    want_json=""
    for a in "$@"; do
      case "$a" in
        --json) want_json=1 ;;
        --*) ;;
      esac
    done
    [ -n "$want_json" ] || exit 0
    # Which packages read as out-of-range right now. NPM_LS_FAIL_PKGS applies
    # from the start (so it trips the BASELINE check); the _AFTER_AUDIT variant
    # only applies once `npm audit fix` has run, which is what makes the
    # per-trial call site reachable - a package that is invalid before the
    # baseline is even validated aborts the run long before any trial.
    bad_now="${NPM_LS_FAIL_PKGS:-}"
    if [ -n "${NPM_LS_FAIL_PKGS_AFTER_AUDIT:-}" ] \
       && [ -n "${NPM_AUDIT_MARKER:-}" ] && [ -f "${NPM_AUDIT_MARKER:-}" ]; then
      bad_now="$NPM_LS_FAIL_PKGS_AFTER_AUDIT"
    fi
    # Mirrors `npm ls --json --depth=0`: every ROOT direct dependency declared
    # in package.json - EVERY section, which is the point - at the version
    # package-lock.json currently resolves for it, with `invalid` set to the
    # string npm emits for the ones NPM_LS_FAIL_PKGS declares out of range. A
    # declared-but-absent optional dependency gets `{}`, as real npm does.
    jq -n --slurpfile pkg package.json --slurpfile lock package-lock.json --arg bad "$bad_now" '
      ($bad | split(",") | map(select(length > 0))) as $badlist
      | ($pkg[0] | (.dependencies // {}) + (.devDependencies // {})
                   + (.optionalDependencies // {}) + (.peerDependencies // {})) as $declared
      | { dependencies: ( $declared | to_entries | map(
            .key as $n
            | ($lock[0].packages["node_modules/" + $n].version // null) as $v
            | { key: $n,
                value: ( if $v == null then {}
                         else { version: $v }
                              + (if ($badlist | index($n))
                                 then { invalid: ("\"" + $declared[$n] + "\" from the root project") }
                                 else {} end)
                         end ) }
          ) | from_entries ) }'
    # Real npm exits 1 when the tree has problems but still writes the JSON, so
    # the caller must not depend on the exit code. Reproduce that here.
    [ -z "$bad_now" ] || exit 1
    exit 0
    ;;
  *) exit 0 ;;
esac
NPMSTUB
chmod +x "$STUB_DIR/npm"

cat > "$STUB_DIR/fake-validate.sh" <<'VALSTUB'
#!/usr/bin/env bash
set -uo pipefail
[ -z "${FORCE_FAIL:-}" ] || { echo "fake-validate: FORCE_FAIL set"; exit 1; }
# With NPM_STRICT_SYNC=1, fail when package-lock.json no longer matches what the
# last install actually put in node_modules - which is what really happens when
# something edits the lockfile and skips the re-install.
if [ -n "${NPM_STRICT_SYNC:-}" ] && [ -n "${NPM_INSTALLED_SNAPSHOT:-}" ] && [ -f "${NPM_INSTALLED_SNAPSHOT:-}" ]; then
  cmp -s package-lock.json "$NPM_INSTALLED_SNAPSHOT" \
    || { echo "fake-validate: node_modules does not match package-lock.json (no install since it changed)"; exit 1; }
fi
BAD="${BAD_PKGS:-}"
[ -n "$BAD" ] || exit 0
# BASE_REF mirrors dep-bisect's --base: the version a package must stay at
# is the one in the baseline commit, which is HEAD only when the failing
# lockfile is uncommitted.
# `:./` is relative to the cwd, so this also works from a subdirectory project (case L1).
head_lock=$(git show "${BASE_REF:-HEAD}:./package-lock.json" 2>/dev/null)
IFS=, read -ra names <<< "$BAD"
for n in ${names[@]+"${names[@]}"}; do
  cur=$(jq -r --arg k "node_modules/$n" '.packages[$k].version // "MISSING"' package-lock.json)
  base=$(printf '%s' "$head_lock" | jq -r --arg k "node_modules/$n" '.packages[$k].version // "MISSING"')
  if [ "$cur" != "$base" ]; then
    echo "fake-validate: $n changed from $base to $cur"
    exit 1
  fi
done
exit 0
VALSTUB
chmod +x "$STUB_DIR/fake-validate.sh"
export PATH="$STUB_DIR:$PATH"
VALIDATE_CMD="bash $STUB_DIR/fake-validate.sh"

# --- fixture repo --------------------------------------------------------------
# lodash/semver/left-pad are root direct deps; left-pad has a nested
# transitive (left-pad/node_modules/nested-thing); "foo" is a workspace
# (link:true + a no-resolved root "" entry) - the shape verified against a
# real fs-eng workspaces monorepo (active-monitoring/package-lock.json).
make_fixture() {
  local dir="$1"
  rm -rf "$dir"; mkdir -p "$dir/packages/foo"
  cat > "$dir/package.json" <<'JSON'
{
  "name": "fixture",
  "version": "1.0.0",
  "workspaces": ["packages/foo"],
  "dependencies": {
    "lodash": "^4.17.20",
    "semver": "^7.5.0",
    "left-pad": "^1.3.0",
    "@fs/internal": "~2.0.0"
  }
}
JSON
  cat > "$dir/packages/foo/package.json" <<'JSON'
{"name": "foo", "version": "1.0.0"}
JSON
  cat > "$dir/package-lock.json" <<'JSON'
{
  "name": "fixture",
  "version": "1.0.0",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {"name": "fixture", "version": "1.0.0",
         "dependencies": {"lodash": "^4.17.20", "semver": "^7.5.0", "left-pad": "^1.3.0", "@fs/internal": "~2.0.0"},
         "workspaces": ["packages/foo"]},
    "packages/foo": {"name": "foo", "version": "1.0.0", "link": true},
    "node_modules/foo": {"resolved": "packages/foo", "link": true},
    "node_modules/lodash": {"version": "4.17.20", "resolved": "https://registry/lodash/-/lodash-4.17.20.tgz"},
    "node_modules/semver": {"version": "7.5.0", "resolved": "https://registry/semver/-/semver-7.5.0.tgz"},
    "node_modules/left-pad": {"version": "1.3.0", "resolved": "https://registry/left-pad/-/left-pad-1.3.0.tgz"},
    "node_modules/left-pad/node_modules/nested-thing": {"version": "1.0.0", "resolved": "https://registry/nested-thing/-/nested-thing-1.0.0.tgz"},
    "node_modules/@fs/internal": {"version": "2.0.0", "resolved": "https://registry/@fs/internal/-/internal-2.0.0.tgz"}
  }
}
JSON
  ( cd "$dir" && git init -q . && git add -A && git -c user.email=t@t -c user.name=t commit -q -m init )
}

# Applies a "rule 1 + rule 3 already ran and it failed" state: bumps the
# given node_modules/<name> versions directly in the working tree (NOT via
# npm - this simulates what already happened before dep-bisect is ever
# invoked).
apply_prebisect_change() {
  local dir="$1"; shift
  local pair name ver
  for pair in "$@"; do
    name="${pair%%=*}"; ver="${pair#*=}"
    jq --arg k "node_modules/$name" --arg v "$ver" \
      '.packages[$k].version = $v' "$dir/package-lock.json" > "$dir/tmp.json"
    mv "$dir/tmp.json" "$dir/package-lock.json"
  done
}

run_bisect() { # run_bisect <dir> [extra args...] -> prints exit code; report/stderr in <dir>.out/ (a sibling, never inside the git tree so it can't pollute `git status`)
  local dir="$1"; shift
  mkdir -p "$dir.out"
  ( cd "$dir" && "$RUNNER" "$SCRIPT" --validate "$VALIDATE_CMD" --report "$dir.out/report.json" "$@" >"$dir.out/stderr.log" 2>&1 )
  echo $?
}

field() { jq -r "$2" "$1" 2>/dev/null; }

# ==============================================================================
echo
echo "case 1: baseline already red -> nothing attributed"
D="$ROOT_WORK/c1"; make_fixture "$D"
apply_prebisect_change "$D" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"
export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(FORCE_FAIL=1 run_bisect "$D")
check "baseline-red: exit 0" "0" "$rc"
check "baseline-red: outcome" "baseline-red" "$(field "$REPORT" .outcome)"
check "baseline-red: no culprits" "0" "$(field "$REPORT" '.culprits | length')"
nc=$(grep -c '^update ' "$NPM_CALLS" 2>/dev/null); check "baseline-red: no update calls issued" "0" "${nc:-0}"

echo
echo "case 2: queue seed is derived from the lockfile diff, not handed in"
D="$ROOT_WORK/c2"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="left-pad" run_bisect "$D")
check "queue seed: exit 0" "0" "$rc"
check "queue seed: outcome" "culprits" "$(field "$REPORT" .outcome)"
check "queue seed: left-pad convicted" "left-pad" "$(field "$REPORT" '.culprits[0].name')"
check "queue seed: lodash accepted" "lodash" "$(field "$REPORT" '.accepted[0].name')"

echo
echo "case 3: split pushes BOTH halves, not just the failing one"
D="$ROOT_WORK/c3"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0;left-pad=1.3.1" BAD_PKGS="left-pad" run_bisect "$D")
check "split-both: exit 0" "0" "$rc"
accepted_names=$(field "$REPORT" '.accepted | map(.name) | sort | join(",")')
check "split-both: lodash+semver both accepted" "lodash,semver" "$accepted_names"
check "split-both: left-pad convicted" "left-pad" "$(field "$REPORT" '.culprits[0].name')"

echo
echo "case 4: npm audit fix reapplied every trial - a regression it causes is convicted, not dropped"
D="$ROOT_WORK/c4"; make_fixture "$D"
# rule 1 bumped lodash; rule 3's audit fix bumped left-pad. left-pad's move
# is the actual regression.
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" NPM_AUDIT_FIX_MOVES="left-pad=1.3.1" BAD_PKGS="left-pad" run_bisect "$D")
check "audit-fix regression: exit 0" "0" "$rc"
check "audit-fix regression: left-pad convicted" "left-pad" "$(field "$REPORT" '.culprits[] | select(.name=="left-pad") | .name')"
check "audit-fix regression: lodash accepted" "lodash" "$(field "$REPORT" '.accepted[] | select(.name=="lodash") | .name')"
audit_calls=$(grep -c '^audit fix' "$NPM_CALLS")
[ "$audit_calls" -ge 2 ] && ok "audit-fix regression: audit fix ran in more than one trial ($audit_calls)" \
                          || bad "audit-fix regression: audit fix ran in more than one trial" "got $audit_calls"

echo
echo "case 5: curation 403 mid-trial is held back, not convicted"
D="$ROOT_WORK/c5"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" NPM_403_PKGS="left-pad" BAD_PKGS="__none__" run_bisect "$D")
check "curation-403: exit 0" "0" "$rc"
check "curation-403: left-pad held back as curation-403" "curation-403" "$(field "$REPORT" '.held_back[] | select(.name=="left-pad") | .reason')"
check "curation-403: left-pad NOT a culprit" "" "$(field "$REPORT" '.culprits[] | select(.name=="left-pad")')"
check "curation-403: lodash still accepted" "lodash" "$(field "$REPORT" '.accepted[] | select(.name=="lodash") | .name')"

echo
echo "case 6: install failure (ERESOLVE) never convicts"
D="$ROOT_WORK/c6"; make_fixture "$D"
# Two changed names, not one: a single-name delta against a green baseline
# is convicted directly without a trial (main()'s documented shortcut,
# since dep-bisect is only ever invoked after rule 1/3's install already
# succeeded) - this case is specifically about a failure DURING a trial's
# own install, which needs at least two names to force a real trial.
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" NPM_ERESOLVE_PKGS="left-pad" BAD_PKGS="__none__" run_bisect "$D")
check "eresolve: exit 0" "0" "$rc"
check "eresolve: held back as install-failed" "install-failed" "$(field "$REPORT" '.held_back[] | select(.name=="left-pad") | .reason')"
check "eresolve: lodash still accepted" "lodash" "$(field "$REPORT" '.accepted[] | select(.name=="lodash") | .name')"
check "eresolve: not a culprit" "" "$(field "$REPORT" '.culprits[] | select(.name=="left-pad")')"

echo
echo "case 7: manifest guard fires when a workspace package.json is touched"
D="$ROOT_WORK/c7"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" NPM_TOUCH_MANIFEST="$D/packages/foo/package.json" BAD_PKGS="__none__" run_bisect "$D")
check "manifest guard: exit 0" "0" "$rc"
conflict_reasons=$(field "$REPORT" '[.held_back[].reason] | unique | join(",")')
case "$conflict_reasons" in
  *audit-fix-conflict*) ok "manifest guard: at least one package held as audit-fix-conflict" ;;
  *) bad "manifest guard: at least one package held as audit-fix-conflict" "got: $conflict_reasons" ;;
esac
git -C "$D" diff --quiet -- packages/foo/package.json \
  && ok "manifest guard: workspace package.json restored clean" \
  || bad "manifest guard: workspace package.json restored clean"

echo
echo "case 8: budget exhaustion yields a clear partial report, not a hang"
D="$ROOT_WORK/c8"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
mkdir -p "$D.out"; CLOCK="$D.out/clock"; echo 1000 > "$CLOCK"
export DEP_BISECT_FAKE_CLOCK_FILE="$CLOCK"
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0;left-pad=1.3.1" BAD_PKGS="left-pad" run_bisect "$D" --budget-seconds 1 --validate-timeout 300)
unset DEP_BISECT_FAKE_CLOCK_FILE
check "budget: exit 0" "0" "$rc"
check "budget: outcome" "budget-exhausted" "$(field "$REPORT" .outcome)"
check "budget: exhausted flag" "true" "$(field "$REPORT" '.budget.exhausted')"
remaining=$(field "$REPORT" '.held_back | map(select(.reason=="budget-exhausted")) | length')
[ "${remaining:-0}" -gt 0 ] && ok "budget: unresolved names reported as held_back{budget-exhausted}" \
                             || bad "budget: unresolved names reported as held_back{budget-exhausted}" "got $remaining"
jq -e 'type' "$REPORT" >/dev/null 2>&1 && ok "budget: report is still valid JSON" || bad "budget: report is still valid JSON"

echo
echo "case 9: accounting invariant (I3) - every changed name lands in exactly one bucket"
D="$ROOT_WORK/c9"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0" BAD_PKGS="__none__" run_bisect "$D")
check "accounting: exit 0" "0" "$rc"
buckets=$(field "$REPORT" '(.accepted + .culprits + .held_back) | map(.name) | sort | join(",")')
check "accounting: both names accounted for" "lodash,semver" "$buckets"

echo
echo "case 10: dirty tree outside the lockfile at start -> aborted"
D="$ROOT_WORK/c10"; make_fixture "$D"
apply_prebisect_change "$D" "left-pad=1.3.1"
echo "stray" >> "$D/package.json"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(BAD_PKGS="left-pad" run_bisect "$D")
check "dirty tree: exit 2" "2" "$rc"
check "dirty tree: outcome aborted" "aborted" "$(field "$REPORT" .outcome)"
has "dirty tree: the stray edit is left for a human, not checked out" "stray" "$D/package.json"

echo
echo "case 11: single changed package with a green baseline needs no trial"
D="$ROOT_WORK/c11"; make_fixture "$D"
apply_prebisect_change "$D" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(BAD_PKGS="left-pad" run_bisect "$D")
check "single-culprit: exit 0" "0" "$rc"
check "single-culprit: left-pad convicted directly" "left-pad" "$(field "$REPORT" '.culprits[0].name')"
update_calls=$(grep -c '^update ' "$NPM_CALLS" 2>/dev/null); check "single-culprit: no trial npm update calls needed" "0" "${update_calls:-0}"

echo
echo "case 12: there is no --exclude - an unknown flag is refused, not ignored"
# The flag existed, nothing ever passed it, and it encoded a second policy beside
# package.json's ranges. Asserting the refusal (rather than just deleting the
# case) is what stops a caller quietly getting no-op behaviour if it comes back.
D="$ROOT_WORK/c12"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0"
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0" BAD_PKGS="__none__" run_bisect "$D" --exclude semver)
check "no --exclude: exits 2 on the unknown argument" "2" "$rc"
has "no --exclude: names the argument it rejected" "unknown argument: --exclude" "$D.out/stderr.log"

echo
echo
echo "case 13: --base <ref>: the failing lockfile is COMMITTED (draft-PR repair shape)"
D="$ROOT_WORK/c13"; make_fixture "$D"
BASE_SHA=$(git -C "$D" rev-parse HEAD)
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
( cd "$D" && git add -A && git -c user.email=t@t -c user.name=t commit -q -m "failing update" )
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
# Without --base, HEAD is the failure itself: delta is empty -> "not a dependency issue"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="left-pad" BASE_REF="$BASE_SHA" run_bisect "$D")
check "committed failure without --base: exit 2 (delta vs HEAD is empty)" "2" "$rc"
check "committed failure without --base: outcome aborted" "aborted" "$(field "$REPORT" .outcome)"
grep -q "unchanged from HEAD" "$D.out/stderr.log" && ok "committed failure without --base: names HEAD in the error" || bad "committed failure without --base: names HEAD in the error"
# With --base, the bisect works exactly as in the uncommitted case
: > "$NPM_CALLS"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="left-pad" BASE_REF="$BASE_SHA" run_bisect "$D" --base "$BASE_SHA")
check "--base: exit 0" "0" "$rc"
check "--base: outcome" "culprits" "$(field "$REPORT" .outcome)"
check "--base: left-pad convicted" "left-pad" "$(field "$REPORT" '.culprits[0].name')"
check "--base: lodash accepted" "lodash" "$(field "$REPORT" '.accepted[0].name')"
check "--base: report records the baseline sha" "$BASE_SHA" "$(field "$REPORT" .baseline.sha)"
check "--base: report records the baseline ref" "$BASE_SHA" "$(field "$REPORT" .baseline.ref)"
# The working tree ends at the repaired lockfile, which differs from HEAD (the failure) - that is the patch a caller pushes
cur_lodash=$(jq -r '.packages["node_modules/lodash"].version' "$D/package-lock.json")
cur_leftpad=$(jq -r '.packages["node_modules/left-pad"].version' "$D/package-lock.json")
check "--base: repaired tree keeps the accepted bump" "4.17.21" "$cur_lodash"
check "--base: repaired tree holds the culprit at baseline" "1.3.0" "$cur_leftpad"
( cd "$D" && git diff --quiet -- package-lock.json ) && bad "--base: repaired lockfile differs from HEAD (it is the patch)" || ok "--base: repaired lockfile differs from HEAD (it is the patch)"

echo
echo "case 14: --base with a ref that was never fetched fails loudly, naming the ref"
D="$ROOT_WORK/c14"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21"
mkdir -p "$D.out"; REPORT="$D.out/report.json"
rc=$(run_bisect "$D" --base origin/does-not-exist)
check "bad --base: exit 2" "2" "$rc"
grep -q "origin/does-not-exist" "$D.out/stderr.log" && ok "bad --base: error names the ref" || bad "bad --base: error names the ref" "$(cat "$D.out/stderr.log")"

echo
echo "case 15: a changed package npm update cannot reproduce is held, not an abort"
# The pass branch only accepted names present in the trial delta. A name npm
# cannot move on its own - a nested transitive only audit fix bumps, or an entry
# the PR removed - therefore never became terminal, drained the queue and tripped
# the I3 accounting check, which aborted the WHOLE run and discarded the correct
# attributions with it. semver is in the changed set but absent from
# NPM_VERSIONS, so `npm update semver` is a no-op: exactly that shape.
D="$ROOT_WORK/c15"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" BAD_PKGS="__none__" run_bisect "$D")
check "not-reproducible: exit 0, not an abort" "0" "$rc"
outcome=$(field "$REPORT" .outcome)
[ "$outcome" != "aborted" ] && ok "not-reproducible: outcome is not aborted (got $outcome)" \
  || bad "not-reproducible: outcome is not aborted" "got: $outcome"
check "not-reproducible: semver is held back with a reason" "not-reproducible" \
  "$(field "$REPORT" '.held_back[] | select(.name == "semver") | .reason')"
check "not-reproducible: the reproducible bump is still accepted" "lodash" \
  "$(field "$REPORT" '.accepted[] | select(.name == "lodash") | .name')"
lacks "not-reproducible: no accounting-invariant error" "accounting invariant violated" "$D.out/stderr.log"

echo
echo "case 16: the range half of the manifest/range guard, at trial time"
# NPM_LS_FAIL_PKGS existed in the stub but no test set it, so
# assert_range_conformance, the RANGE_VIOLATION detail and the range-caused
# audit-fix-conflict hold had zero coverage - the same defined-but-never-set
# shape that let the optional/peerDependencies bug survive three rounds.
# _AFTER_AUDIT keeps the baseline clean so the run reaches a trial at all.
D="$ROOT_WORK/c16"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" NPM_AUDIT_MARKER="$D.out/audit-marker" \
     NPM_LS_FAIL_PKGS_AFTER_AUDIT="lodash" BAD_PKGS="__none__" run_bisect "$D")
check "range guard: exit 0" "0" "$rc"
reasons=$(field "$REPORT" '[.held_back[].reason] | unique | join(",")')
case "$reasons" in
  *audit-fix-conflict*) ok "range guard: held as audit-fix-conflict" ;;
  *) bad "range guard: held as audit-fix-conflict" "got: $reasons" ;;
esac
has "range guard: the detail names the range violation" "resolved outside its declared range" "$REPORT"
has "range guard: the detail names the offending package" "lodash" "$REPORT"

echo
echo "case 17: a baseline already out of range is tolerated, not an abort"
# dependency-update.mjs deliberately tolerates a pre-existing out-of-range direct
# dependency (violationsAtStart / newOutOfRangeDirectDeps) because a range
# hand-narrowed without reinstalling leaves the repo that way before any of this
# runs. The bisect used to call the same state an invariant breach and exit 2,
# so such a repo got weekly PRs it could never repair and nothing said why.
# Only NEW violations are attributable - case 16 covers those.
D="$ROOT_WORK/c17"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" NPM_LS_FAIL_PKGS="semver" BAD_PKGS="__none__" run_bisect "$D")
check "pre-existing violation: exit 0" "0" "$rc"
outcome=$(field "$REPORT" .outcome)
[ "$outcome" != "aborted" ] && ok "pre-existing violation: not aborted (got $outcome)" \
  || bad "pre-existing violation: not aborted" "got: $outcome"
# One-package delta, so it is convicted directly without a trial (case 11) -
# the point here is that attribution happens at all instead of aborting.
check "pre-existing violation: attribution still happens" "lodash" \
  "$(field "$REPORT" '.culprits[0].name')"
has "pre-existing violation: warned, naming the package and that it is not ours" "not attributable to this PR" "$D.out/stderr.log"
has "pre-existing violation: the warning names the package" "semver" "$D.out/stderr.log"
check "pre-existing violation: semver is not held back for it" "" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "semver")] | .[0].reason // ""')"

echo
echo "case 18: npm ci failing during a restore is a hard stop, not a silent retry"
# NPM_CI_FAIL was the other knob no test set. restore_from exits 2 mid-loop; if
# that ever degraded to a warning, every later trial would run on a tree that
# does not match its lockfile.
D="$ROOT_WORK/c18"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21"
mkdir -p "$D.out"; REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" NPM_CI_FAIL=1 BAD_PKGS="__none__" run_bisect "$D")
check "npm ci failure: exit 2" "2" "$rc"
has "npm ci failure: error says what it was doing" "npm ci failed while restoring" "$D.out/stderr.log"

echo
echo "case 19: audit fix exiting 1 with vulnerabilities left is benign, not a hold"
# The health probe used to be a pipeline: `npm audit --json | jq -e .metadata`
# under `pipefail` inherits NPM's exit status, and npm audit exits 1 whenever any
# vulnerability remains - which is the normal state of most repos and exactly the
# audit_rc==1 case that reaches the probe. So it could never pass: every trial
# was held back as audit-fix-failed and nothing was ever convicted.
D="$ROOT_WORK/c19"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0" NPM_AUDIT_FIX_RC=1 NPM_AUDIT_TOTAL=3 \
     BAD_PKGS="semver" run_bisect "$D")
check "audit rc1: exit 0" "0" "$rc"
check "audit rc1: the real culprit is still convicted" "semver" "$(field "$REPORT" '.culprits[0].name')"
check "audit rc1: nothing held back as audit-fix-failed" "" \
  "$(field "$REPORT" '[.held_back[] | select(.reason == "audit-fix-failed")] | .[0].reason // ""')"
check "audit rc1: the innocent package is accepted" "lodash" \
  "$(field "$REPORT" '.accepted[] | select(.name == "lodash") | .name')"

echo
echo "case 20: audit fix failing for real still holds the subset - with versions"
# The other half of the probe: a status that is NOT 1 is a real failure, so the
# subset is held rather than validated against a state that was never tested.
# Also the held_back from/to check - every hold used to hardcode null, so the
# issues the agent files came out titled "<pkg> null -> null held back: ...".
D="$ROOT_WORK/c20"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0" NPM_AUDIT_FIX_RC=2 BAD_PKGS="__none__" run_bisect "$D")
check "audit rc2: exit 0" "0" "$rc"
check "audit rc2: held back as audit-fix-failed" "audit-fix-failed" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "lodash")] | .[0].reason')"
check "audit rc2: the hold records the real from version" "4.17.20" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "lodash")] | .[0].from')"
check "audit rc2: the hold records the real to version" "4.17.21" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "lodash")] | .[0].to')"

echo
echo "case 21: a curation 403 on a SCOPED package holds only that package"
# The tarball-URL extraction could not span a scope slash, so /@fs/internal/-/...
# yielded "internal", never matched the subset name "@fs/internal", the name list
# never shrank, the retry loop burned every pass on an identical set and the whole
# subset was held as curation-blocked - innocent packages included. @fs/* under
# Artifactory curation is the case the update script's own header leads with.
D="$ROOT_WORK/c21"; make_fixture "$D"
apply_prebisect_change "$D" "@fs/internal=2.0.1" "lodash=4.17.21"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="@fs/internal=2.0.1;lodash=4.17.21" NPM_403_PKGS="@fs/internal" \
     BAD_PKGS="__none__" run_bisect "$D")
check "scoped 403: exit 0" "0" "$rc"
check "scoped 403: the scoped package is held" "curation-403" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "@fs/internal")] | .[0].reason')"
check "scoped 403: with its real versions" "2.0.0 -> 2.0.1" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "@fs/internal")] | "\(.[0].from) -> \(.[0].to)"')"
check "scoped 403: the innocent package is NOT held with it" "lodash" \
  "$(field "$REPORT" '.accepted[] | select(.name == "lodash") | .name')"
# Attribution alone does not prove the extraction worked: when the name is not
# recognised, the retry loop still burns every pass on an identical set and the
# subset then gets split until each name is isolated, which reaches the same
# answer by brute force. The install count is what distinguishes them: two when
# the name is parsed and the retry drops it, ~10 when it is not recognised and
# every pass retries an identical set - budget spent for nothing on a real repo.
upd=$(grep -c '^update ' "$D.out/calls.txt" 2>/dev/null || echo 0)
[ "${upd:-0}" -le 4 ] && ok "scoped 403: no retry storm ($upd npm update calls)" \
  || bad "scoped 403: no retry storm" "$upd npm update calls - the name was not recognised"

echo
echo "case 22: reverting a re-bumped terminal package re-syncs before validating"
# The conflict revert edits package-lock.json with jq and nothing else, so
# node_modules still held the version the lockfile no longer recorded. Validating
# there breaks I1/I2 either way it lands: a failure is blamed on whatever else is
# in the subset, a pass promotes a lockfile that was never installed.
# NPM_STRICT_SYNC makes the validate stub model that - it fails when the lockfile
# has changed since the last install.
D="$ROOT_WORK/c22"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0;left-pad=1.3.1" NPM_403_PKGS="left-pad" \
     NPM_AUDIT_FIX_MOVES="left-pad=1.3.1" NPM_INSTALLED_SNAPSHOT="$D.out/installed-lock.json" \
     NPM_STRICT_SYNC=1 BAD_PKGS="__none__" run_bisect "$D")
check "revert re-sync: exit 0" "0" "$rc"
check "revert re-sync: left-pad held for curation, not convicted" "curation-403" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "left-pad")] | .[0].reason')"
check "revert re-sync: nothing is wrongly convicted" "0" \
  "$(field "$REPORT" '.culprits | length')"
check "revert re-sync: the innocent packages are accepted" "lodash,semver" \
  "$(field "$REPORT" '[.accepted[].name] | sort | join(",")')"

echo
echo "case 22b: npm ci refusing the repaired lockfile holds that trial, and the run goes on"
# PERF-4829: the re-sync after a revert used to die, losing every attribution
# the run had made. Same shape as case 22, but npm ci refuses the first
# repaired lockfile - the first one carrying the moved lodash is always a
# re-sync, since audit fix re-bumps left-pad and forces a revert every trial.
D="$ROOT_WORK/c22b"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0;left-pad=1.3.1" NPM_403_PKGS="left-pad" \
     NPM_AUDIT_FIX_MOVES="left-pad=1.3.1" NPM_INSTALLED_SNAPSHOT="$D.out/installed-lock.json" \
     NPM_CI_FAIL_ONCE_IF='.packages["node_modules/lodash"].version == "4.17.21"' \
     NPM_CI_FAIL_ONCE_MARKER="$D.out/ci-failed-once" \
     NPM_STRICT_SYNC=1 BAD_PKGS="__none__" run_bisect "$D")
check "repair refused: exit 0, not an abort" "0" "$rc"
check "repair refused: npm ci did refuse one re-sync" "yes" "$([ -e "$D.out/ci-failed-once" ] && echo yes || echo no)"
has "repair refused: the log says it held instead" "npm ci refused the repaired lockfile" "$D.out/stderr.log"
check "repair refused: the trial is recorded as unrepairable" "1" \
  "$(field "$REPORT" '[.trials[] | select(.result == "lockfile-unrepairable")] | length')"
check "repair refused: nothing is convicted" "0" "$(field "$REPORT" '.culprits | length')"
check "repair refused: every changed name lands in a bucket" "left-pad,lodash,semver" \
  "$(field "$REPORT" '[(.accepted[], .held_back[], .culprits[]).name] | unique | join(",")')"

echo
echo "case 22c: a registry blip during that re-sync is an install failure, not an unrepairable lockfile"
D="$ROOT_WORK/c22c"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0;left-pad=1.3.1" NPM_403_PKGS="left-pad" \
     NPM_AUDIT_FIX_MOVES="left-pad=1.3.1" NPM_INSTALLED_SNAPSHOT="$D.out/installed-lock.json" \
     NPM_CI_FAIL_ONCE_IF='.packages["node_modules/lodash"].version == "4.17.21"' \
     NPM_CI_FAIL_ONCE_MARKER="$D.out/ci-failed-once" NPM_CI_FAIL_ONCE_NETWORK=1 \
     NPM_STRICT_SYNC=1 BAD_PKGS="__none__" run_bisect "$D")
check "re-sync blip: exit 0" "0" "$rc"
check "re-sync blip: npm ci did fail once" "yes" "$([ -e "$D.out/ci-failed-once" ] && echo yes || echo no)"
check "re-sync blip: not called an unrepairable lockfile" "0" \
  "$(field "$REPORT" '[.trials[] | select(.result == "lockfile-unrepairable")] + [.held_back[] | select(.reason == "lockfile-unrepairable")] | length')"
check "re-sync blip: nothing is convicted" "0" "$(field "$REPORT" '.culprits | length')"
check "re-sync blip: every changed name lands in a bucket" "left-pad,lodash,semver" \
  "$(field "$REPORT" '[(.accepted[], .held_back[], .culprits[]).name] | unique | join(",")')"

echo
echo "case 22d: a package one the subset moved pins exactly is tried together with it, and an innocent pair is accepted"
# PERF-5018, active-monitoring-wdiohelper#109: puppeteer-core 25.19.0 needs
# @puppeteer/browsers at exactly 3.3.0. @puppeteer/browsers is tried first and
# cannot move on its own (puppeteer-core 25.17.0 pins 3.2.7), so it is held;
# the puppeteer-core trial then moves it anyway, and reverting it to 3.2.7
# left a lockfile npm ci refuses ("lock file's @puppeteer/browsers@3.2.7 does
# not satisfy @puppeteer/browsers@3.3.0"). That aborted the run with exit 2
# and no report. Holding the trial instead (PERF-4829) still lost the pair:
# nothing was broken, yet both ended held and nothing was accepted. PERF-4830:
# the held one is taken back and the two are tried as one subset.
c22d_fixture() { # c22d_fixture <dir> [extra name=version...]
  local dir="$1"; shift
  make_fixture "$dir"
  ( cd "$dir" || exit 1
    jq '.dependencies["puppeteer-core"] = "^25.17.0"' package.json > tmp.json && mv tmp.json package.json
    jq '.packages[""].dependencies["puppeteer-core"] = "^25.17.0"
        | .packages["node_modules/puppeteer-core"] = {"version": "25.17.0", "resolved": "https://registry/puppeteer-core/-/puppeteer-core-25.17.0.tgz", "dependencies": {"@puppeteer/browsers": "3.2.7"}}
        | .packages["node_modules/@puppeteer/browsers"] = {"version": "3.2.7", "resolved": "https://registry/@puppeteer/browsers/-/browsers-3.2.7.tgz"}' \
      package-lock.json > tmp.json && mv tmp.json package-lock.json
    git add -A && git -c user.email=t@t -c user.name=t commit -q -m puppeteer )
  apply_prebisect_change "$dir" "puppeteer-core=25.19.0" "@puppeteer/browsers=3.3.0" "$@"
  jq '.packages["node_modules/puppeteer-core"].dependencies["@puppeteer/browsers"] = "3.3.0"' "$dir/package-lock.json" > "$dir/tmp.json" && mv "$dir/tmp.json" "$dir/package-lock.json"
  mkdir -p "$dir.out"; NPM_CALLS="$dir.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
  REPORT="$dir.out/report.json"
}
bucket_of() { # bucket_of <report> <name> -> accepted | culprit | held:<reason> | none
  jq -r --arg n "$2" 'if any(.accepted[]; .name == $n) then "accepted"
    elif any(.culprits[]; .name == $n) then "culprit"
    else ([.held_back[] | select(.name == $n) | "held:\(.reason)"] | first // "none") end' "$1" 2>/dev/null
}
D="$ROOT_WORK/c22d"; c22d_fixture "$D"
rc=$(NPM_VERSIONS="puppeteer-core=25.19.0" NPM_PINS="puppeteer-core@25.19.0>@puppeteer/browsers=3.3.0" \
     NPM_CI_EXACT_PINS=1 BAD_PKGS="__none__" run_bisect "$D")
check "exact pin: exit 0, not an abort" "0" "$rc"
check "exact pin: a report, not an aborted run" "true" "$(field "$REPORT" '.outcome != "aborted"')"
check "exact pin: npm ci never saw a lockfile out of sync" "0" "$(grep -c 'does not satisfy' "$D.out/stderr.log")"
# Since the seeding by coupling group (PERF-4830, ppaas-controller#559) the pair
# is one unit from the first trial, so it no longer has to fail a repair to
# be taken back together: the log names the group instead of a broken edge.
has "exact pin: the pair is seeded as one coupling group" "coupling group (npm moves these only together, so they are tried as one): @puppeteer/browsers, puppeteer-core" "$D.out/stderr.log"
lacks "exact pin: no trial fails a repair over the pin" "could not repair the lockfile" "$D.out/stderr.log"
check "exact pin: @puppeteer/browsers is accepted" "accepted" "$(bucket_of "$REPORT" "@puppeteer/browsers")"
check "exact pin: puppeteer-core is accepted" "accepted" "$(bucket_of "$REPORT" "puppeteer-core")"
check "exact pin: both, and only both, are accepted" "@puppeteer/browsers,puppeteer-core" \
  "$(field "$REPORT" '[.accepted[].name] | sort | join(",")')"
check "exact pin: nothing is held" "0" "$(field "$REPORT" '.held_back | length')"
check "exact pin: nothing is convicted" "0" "$(field "$REPORT" '.culprits | length')"
check "exact pin: the pair was tried together, once" "1" \
  "$(field "$REPORT" '[.trials[] | select(.requested == "@puppeteer/browsers,puppeteer-core")] | length')"

echo
echo "case 22e: a broken member of an exact-pin pair holds the pair together, never one accepted or blamed apart"
D="$ROOT_WORK/c22e"; c22d_fixture "$D"
rc=$(NPM_VERSIONS="puppeteer-core=25.19.0" NPM_PINS="puppeteer-core@25.19.0>@puppeteer/browsers=3.3.0" \
     NPM_CI_EXACT_PINS=1 BAD_PKGS="puppeteer-core" run_bisect "$D")
check "broken pin pair: exit 0" "0" "$rc"
check "broken pin pair: a report, not an aborted run" "true" "$(field "$REPORT" '.outcome != "aborted"')"
check "broken pin pair: npm ci never saw a lockfile out of sync" "0" "$(grep -c 'does not satisfy' "$D.out/stderr.log")"
check "broken pin pair: @puppeteer/browsers is held as not-isolatable" "held:not-isolatable" "$(bucket_of "$REPORT" "@puppeteer/browsers")"
check "broken pin pair: puppeteer-core is held as not-isolatable" "held:not-isolatable" "$(bucket_of "$REPORT" "puppeteer-core")"
check "broken pin pair: the hold names its partner" "true" \
  "$(field "$REPORT" '.held_back[] | select(.name == "@puppeteer/browsers") | .detail | startswith("coupling group: @puppeteer/browsers, puppeteer-core - ")')"
check "broken pin pair: nothing is accepted" "0" "$(field "$REPORT" '.accepted | length')"
check "broken pin pair: nothing is convicted" "0" "$(field "$REPORT" '.culprits | length')"

echo
echo "case 22f: an innocent exact-pin pair is accepted while an unrelated package is convicted"
# The run the bisect actually sees: it only starts because something failed.
D="$ROOT_WORK/c22f"; c22d_fixture "$D" "lodash=4.17.21"
rc=$(NPM_VERSIONS="puppeteer-core=25.19.0;lodash=4.17.21" NPM_PINS="puppeteer-core@25.19.0>@puppeteer/browsers=3.3.0" \
     NPM_CI_EXACT_PINS=1 BAD_PKGS="lodash" run_bisect "$D")
check "pin pair and culprit: exit 0" "0" "$rc"
check "pin pair and culprit: npm ci never saw a lockfile out of sync" "0" "$(grep -c 'does not satisfy' "$D.out/stderr.log")"
check "pin pair and culprit: @puppeteer/browsers is accepted" "accepted" "$(bucket_of "$REPORT" "@puppeteer/browsers")"
check "pin pair and culprit: puppeteer-core is accepted" "accepted" "$(bucket_of "$REPORT" "puppeteer-core")"
check "pin pair and culprit: lodash is convicted" "culprit" "$(bucket_of "$REPORT" "lodash")"
check "pin pair and culprit: nothing is held" "0" "$(field "$REPORT" '.held_back | length')"
check "pin pair and culprit: the pair was tried together, once" "1" \
  "$(field "$REPORT" '[.trials[] | select(.requested == "@puppeteer/browsers,puppeteer-core")] | length')"
check "pin pair and culprit: the accepted set re-validates" "pass" "$(field "$REPORT" '.final.validated')"

echo
echo "case 22g: a parent and the child it pins exactly are tried as one, though their names sort into different halves (ppaas-controller#559)"
# PERF-4830, ppaas-controller#559: next pins @next/env and @next/swc-* exactly,
# typescript-eslint its @typescript-eslint/*, and an alphabetical split put
# each scoped child in the first half and its parent in the second. npm
# cannot move the child alone, so its half moved nothing for it and held it
# not-reproducible; then every trial holding the parent failed its repair
# against the held child and split again, until the budget ran out with the
# parents never tried. Here zz-parent 2.0.0 pins @aa/child 2.0.0 exactly,
# sorted to opposite ends of the changed set.
c22g_fixture() {
  local dir="$1"
  make_fixture "$dir"
  ( cd "$dir" || exit 1
    jq '.dependencies["zz-parent"] = "^1.0.0"' package.json > tmp.json && mv tmp.json package.json
    jq '.packages[""].dependencies["zz-parent"] = "^1.0.0"
        | .packages["node_modules/zz-parent"] = {"version": "1.0.0", "resolved": "https://registry/zz-parent/-/zz-parent-1.0.0.tgz", "dependencies": {"@aa/child": "1.0.0"}}
        | .packages["node_modules/@aa/child"] = {"version": "1.0.0", "resolved": "https://registry/@aa/child/-/child-1.0.0.tgz"}' \
      package-lock.json > tmp.json && mv tmp.json package-lock.json
    git add -A && git -c user.email=t@t -c user.name=t commit -q -m pinned-child )
  apply_prebisect_change "$dir" "@aa/child=2.0.0" "lodash=4.17.21" "semver=7.6.0" "zz-parent=2.0.0"
  jq '.packages["node_modules/zz-parent"].dependencies["@aa/child"] = "2.0.0"' "$dir/package-lock.json" > "$dir/tmp.json" && mv "$dir/tmp.json" "$dir/package-lock.json"
  mkdir -p "$dir.out"; NPM_CALLS="$dir.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
  REPORT="$dir.out/report.json"
}
C22G_ENV=(NPM_VERSIONS="@aa/child=2.0.0;lodash=4.17.21;semver=7.6.0;zz-parent=2.0.0" NPM_PINS="zz-parent@2.0.0>@aa/child=2.0.0" NPM_CI_EXACT_PINS=1 NPM_UPDATE_HONORS_PINS=1)
split_pair_trials() { # trials that asked for one of the pair without the other
  field "$1" '[.trials[] | (.requested | split(",")) as $r | select(($r | index("@aa/child")) != ($r | index("zz-parent")) and ((($r | index("@aa/child")) == null) or (($r | index("zz-parent")) == null)))] | length'
}

D="$ROOT_WORK/c22g"; c22g_fixture "$D"
rc=$(export "${C22G_ENV[@]}" BAD_PKGS="lodash"; run_bisect "$D")
check "pinned child: exit 0" "0" "$rc"
has "pinned child: seeded as one coupling group" "coupling group (npm moves these only together, so they are tried as one): @aa/child, zz-parent" "$D.out/stderr.log"
check "pinned child: no trial asked for one of the pair without the other" "0" "$(split_pair_trials "$REPORT")"
lacks "pinned child: no trial fails a repair over the pin" "could not repair the lockfile" "$D.out/stderr.log"
check "pinned child: @aa/child is accepted" "accepted" "$(bucket_of "$REPORT" "@aa/child")"
check "pinned child: zz-parent is accepted" "accepted" "$(bucket_of "$REPORT" "zz-parent")"
check "pinned child: semver is accepted" "accepted" "$(bucket_of "$REPORT" "semver")"
check "pinned child: lodash is convicted" "culprit" "$(bucket_of "$REPORT" "lodash")"
check "pinned child: nothing is held" "0" "$(field "$REPORT" '.held_back | length')"
check "pinned child: the accepted set re-validates" "pass" "$(field "$REPORT" '.final.validated')"

echo
echo "case 22h: a broken parent holds the child it pins with it, and nothing else"
D="$ROOT_WORK/c22h"; c22g_fixture "$D"
rc=$(export "${C22G_ENV[@]}" BAD_PKGS="zz-parent"; run_bisect "$D")
check "broken parent: exit 0" "0" "$rc"
check "broken parent: no trial asked for one of the pair without the other" "0" "$(split_pair_trials "$REPORT")"
check "broken parent: zz-parent is held as not-isolatable" "held:not-isolatable" "$(bucket_of "$REPORT" "zz-parent")"
check "broken parent: @aa/child is held with it" "held:not-isolatable" "$(bucket_of "$REPORT" "@aa/child")"
check "broken parent: the rest is accepted" "lodash,semver" "$(field "$REPORT" '[.accepted[].name] | sort | join(",")')"
check "broken parent: nothing is convicted" "0" "$(field "$REPORT" '.culprits | length')"

echo
echo "case 22i: a package whose new version needs a convicted one is held without a trial of its own"
# Code review on PERF-4830: B can move alone when only the head's A needs its
# new version, so A and B are not one group - but once B is convicted, A cannot
# move, and finding that out a trial per dependent spent the whole budget on
# a hub like @aws-sdk/core in the #559 replay. zz-dep 2.0.0 needs aa-core 2.0.0
# (NPM_PINS: its update brings aa-core along, as npm does); zz-dep 1.0.0 took
# aa-core >=1.0.0, so aa-core 2.0.0 can move alone.
c22i_fixture() {
  local dir="$1"
  make_fixture "$dir"
  ( cd "$dir" || exit 1
    jq '.dependencies["zz-dep"] = "^1.0.0" | .dependencies["aa-core"] = ">=1.0.0"' package.json > tmp.json && mv tmp.json package.json
    jq '.packages[""].dependencies["zz-dep"] = "^1.0.0" | .packages[""].dependencies["aa-core"] = ">=1.0.0"
        | .packages["node_modules/zz-dep"] = {"version": "1.0.0", "resolved": "https://registry/zz-dep/-/zz-dep-1.0.0.tgz", "dependencies": {"aa-core": ">=1.0.0"}}
        | .packages["node_modules/aa-core"] = {"version": "1.0.0", "resolved": "https://registry/aa-core/-/aa-core-1.0.0.tgz"}' \
      package-lock.json > tmp.json && mv tmp.json package-lock.json
    git add -A && git -c user.email=t@t -c user.name=t commit -q -m hub )
  apply_prebisect_change "$dir" "aa-core=2.0.0" "lodash=4.17.21" "semver=7.6.0" "zz-dep=2.0.0"
  jq '.packages["node_modules/zz-dep"].dependencies["aa-core"] = "2.0.0"' "$dir/package-lock.json" > "$dir/tmp.json" && mv "$dir/tmp.json" "$dir/package-lock.json"
  mkdir -p "$dir.out"; NPM_CALLS="$dir.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
  REPORT="$dir.out/report.json"
}
D="$ROOT_WORK/c22i"; c22i_fixture "$D"
rc=$(export NPM_VERSIONS="aa-core=2.0.0;lodash=4.17.21;semver=7.6.0;zz-dep=2.0.0" NPM_PINS="zz-dep@2.0.0>aa-core=2.0.0" NPM_CI_EXACT_PINS=1 BAD_PKGS="aa-core"; run_bisect "$D")
check "needs a culprit: exit 0" "0" "$rc"
lacks "needs a culprit: not seeded as a group, aa-core can move alone" "coupling group" "$D.out/stderr.log"
check "needs a culprit: aa-core is convicted" "culprit" "$(bucket_of "$REPORT" "aa-core")"
check "needs a culprit: zz-dep is held as lockfile-unrepairable" "held:lockfile-unrepairable" "$(bucket_of "$REPORT" "zz-dep")"
check "needs a culprit: the hold names what it needs" "true" \
  "$(field "$REPORT" '.held_back[] | select(.name == "zz-dep") | .detail | contains("needs aa-core'"'"'s new version")')"
has "needs a culprit: zz-dep was held without a trial" "held without a trial, needing a package held at baseline: zz-dep" "$D.out/stderr.log"
check "needs a culprit: the rest is accepted" "lodash,semver" "$(field "$REPORT" '[.accepted[].name] | sort | join(",")')"
check "needs a culprit: the accepted set re-validates" "pass" "$(field "$REPORT" '.final.validated')"

echo
echo "case 23: a FAILING trial that reproduced only part of its subset"
# Case 15 covers this on the pass branch. The fail branch had only the
# empty-delta fallback: with dn a non-empty STRICT subset of the subset, the
# convicted name is dn[0] and h1/h2 are split from dn, so the leftover names
# were neither convicted nor requeued, never became terminal, and tripped I3 -
# aborting the run and discarding the conviction that did succeed.
#
# THREE changed packages, deliberately: the queue is seeded by splitting the
# changed set in two, so two names only ever yield single-name subsets and the
# strict-subset case cannot arise. Sorted, {left-pad, lodash, semver} splits
# into {left-pad} and {lodash, semver}; that second trial reproduces lodash
# (which breaks validation) but not semver, which is absent from NPM_VERSIONS.
D="$ROOT_WORK/c23"; make_fixture "$D"
apply_prebisect_change "$D" "left-pad=1.3.1" "lodash=4.17.21" "semver=7.6.0"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="left-pad=1.3.1;lodash=4.17.21" BAD_PKGS="lodash" run_bisect "$D")
check "partial fail: exit 0, not an abort" "0" "$rc"
outcome=$(field "$REPORT" .outcome)
[ "$outcome" != "aborted" ] && ok "partial fail: outcome is not aborted (got $outcome)" \
  || bad "partial fail: outcome is not aborted" "got: $outcome"
check "partial fail: a multi-name subset was actually trialled" "lodash,semver" \
  "$(field "$REPORT" '[.trials[] | select(.requested | contains(","))] | .[0].requested')"
check "partial fail: the reproducible breaker is convicted" "lodash" \
  "$(field "$REPORT" '.culprits[0].name')"
check "partial fail: the un-reproducible name is held, not dropped" "not-reproducible" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "semver")] | .[0].reason')"
check "partial fail: the hold carries its real versions" "7.5.0 -> 7.6.0" \
  "$(field "$REPORT" '[.held_back[] | select(.name == "semver")] | "\(.[0].from) -> \(.[0].to)"')"
check "partial fail: the innocent package is still accepted" "left-pad" \
  "$(field "$REPORT" '.accepted[] | select(.name == "left-pad") | .name')"
lacks "partial fail: no accounting-invariant error" "accounting invariant violated" "$D.out/stderr.log"

echo
echo "case 24: npm audit fix refused by curation is held back, not read as benign"
# `npm audit fix` exits 1 both for "unresolved vulnerabilities remain" (benign,
# the usual state of most repos) and for a curation 403 that refused a
# remediation. `npm audit --json` answers fine in both, so the report probe
# alone could not tell them apart: it accepted the trial and the accepted
# lockfile silently dropped the security fix the PR head carried. npm names the
# failure in its own output, so that decides now - the same call
# dependency-update.mjs makes.
# Two changed packages, because a single-name change is convicted without any
# trial and the audit-fix path would never be reached.
D="$ROOT_WORK/c24"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="lodash" NPM_AUDIT_FIX_403="undici" run_bisect "$D")
check "audit 403: exit 0, reported rather than aborted" "0" "$rc"
reasons=$(field "$REPORT" '[.held_back[].reason] | join(",")')
case "$reasons" in
  *audit-fix-failed*) ok "audit 403: held back as audit-fix-failed" ;;
  *) bad "audit 403: held back as audit-fix-failed" "got: $reasons" ;;
esac
has "audit 403: the excerpt carries npm's own words" "blocked by jfrog packages curation" "$REPORT"
lacks "audit 403: no accounting-invariant error" "accounting invariant violated" "$D.out/stderr.log"

echo
echo "case 25: npm audit fix exiting 1 with only unresolved vulnerabilities is still benign"
# The other side of case 24: this is the normal state of most repos and must
# not be held back, or the bisect convicts nothing ever again.
D="$ROOT_WORK/c25"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="lodash" NPM_AUDIT_FIX_RC=1 run_bisect "$D")
check "audit rc1: exit 0" "0" "$rc"
check "audit rc1: the innocent package is still accepted" "left-pad" "$(field "$REPORT" '.accepted[] | select(.name=="left-pad") | .name')"
check "audit rc1: the breaker is still convicted" "lodash" "$(field "$REPORT" '.culprits[] | select(.name=="lodash") | .name')"
reasons=$(field "$REPORT" '[.held_back[].reason] | join(",")')
case "$reasons" in
  *audit-fix-failed*) bad "audit rc1: NOT held back as audit-fix-failed" "got: $reasons" ;;
  *) ok "audit rc1: not held back as audit-fix-failed" ;;
esac

echo
echo "case 26: a benign ERESOLVE warning from audit fix must not hold back the trial"
# `audit_out` folds stderr in, so npm's routine "npm warn ERESOLVE overriding
# peer dependency" used to match the bare ERESOLVE token, classify as
# `eresolve`, and hold the whole subset back as audit-fix-failed - in any repo
# with an `overrides` block, i.e. every trial, every run.
D="$ROOT_WORK/c26"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="lodash" \
     NPM_AUDIT_FIX_RC=1 NPM_AUDIT_FIX_ERESOLVE_WARN=1 run_bisect "$D")
check "eresolve warn: exit 0" "0" "$rc"
check "eresolve warn: the breaker is still convicted" "lodash" "$(field "$REPORT" '.culprits[] | select(.name=="lodash") | .name')"
check "eresolve warn: the innocent package is still accepted" "left-pad" "$(field "$REPORT" '.accepted[] | select(.name=="left-pad") | .name')"
reasons=$(field "$REPORT" '[.held_back[].reason] | join(",")')
case "$reasons" in
  *audit-fix-failed*) bad "eresolve warn: NOT held back as audit-fix-failed" "got: $reasons" ;;
  *) ok "eresolve warn: not held back as audit-fix-failed" ;;
esac

echo
echo "case 27: a curation 403 during audit fix is STILL held back"
# The other half of case 26: narrowing the gate to curation-403 must not
# weaken the case the gate was added for.
D="$ROOT_WORK/c27"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="lodash" \
     NPM_AUDIT_FIX_403="undici" NPM_AUDIT_FIX_ERESOLVE_WARN=1 run_bisect "$D")
check "403+warn: exit 0" "0" "$rc"
reasons=$(field "$REPORT" '[.held_back[].reason] | join(",")')
case "$reasons" in
  *audit-fix-failed*) ok "403+warn: still held back as audit-fix-failed" ;;
  *) bad "403+warn: still held back as audit-fix-failed" "got: $reasons" ;;
esac

echo
echo "case 28: the workflow's own staged wrappers do not read as a dirty tree"
# dep-bisect aborts at startup if anything but package-lock.json is dirty. The
# workflow writes `.github/aw/dep-*` into .git/info/exclude before invoking
# this script, which is what keeps its staged files out of git status -
# NOT a filter in here. This case reproduces that setup so the arrangement is
# actually covered rather than assumed: an earlier version of this suite
# created the files without the exclude entry, "failed", and led to a filter
# being added in here that weakened the assert for no gain.
D="$ROOT_WORK/c28"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21"
mkdir -p "$D/.github/aw"
for f in dep-validate.sh dep-npm-update.sh dep-validate-cmd dep-validate-head.log; do
  : > "$D/.github/aw/$f"
done
echo '.github/aw/dep-*' >> "$D/.git/info/exclude"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" BAD_PKGS="lodash" run_bisect "$D")
check "staged wrappers: did not abort" "0" "$rc"
lacks "staged wrappers: no dirty-tree error" "working tree is dirty outside package-lock.json" "$D.out/stderr.log"
check "staged wrappers: still convicted the breaker" "lodash" "$(field "$REPORT" '.culprits[] | select(.name=="lodash") | .name')"

echo
echo "case 29: an untracked file outside the excluded glob still aborts"
# Two shapes, because a directory-wide filter would have hidden the second and
# looked correct against the first.
D="$ROOT_WORK/c29"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21"
echo "rogue" > "$D/src-rogue.js"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" BAD_PKGS="lodash" run_bisect "$D")
check "rogue at root: aborted with exit 2" "2" "$rc"
has "rogue at root: said why" "working tree is dirty outside package-lock.json" "$D.out/stderr.log"

D="$ROOT_WORK/c29b"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21"
mkdir -p "$D/.github/aw"; echo '.github/aw/dep-*' >> "$D/.git/info/exclude"
: > "$D/.github/aw/dep-validate.sh"        # excluded, expected
echo "rogue" > "$D/.github/aw/rogue"        # NOT matched by dep-* - must still abort
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" BAD_PKGS="lodash" run_bisect "$D")
check "rogue inside .github/aw: aborted with exit 2" "2" "$rc"
has "rogue inside .github/aw: said why" "working tree is dirty outside package-lock.json" "$D.out/stderr.log"
# -uall is what makes this name the file. Without it git collapses the
# untracked directory to `?? .github/aw/` and the abort still fires, but the
# reader is pointed at a directory instead of the one file that caused it.
has "rogue inside .github/aw: named the file, not the directory" ".github/aw/rogue" "$D.out/stderr.log"


echo
echo "case 31: a curation 403 is held back even behind a pipe-buffer of output"
# Same SIGPIPE trap as case 30, in the classifier branch ABOVE it: the curation
# check was also `printf | grep -q`, so an early E403 followed by a large log
# classified as install-error and the subset was accepted rather than held back.
for kb in 0 512; do
  D="$ROOT_WORK/c31_$kb"; make_fixture "$D"
  apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
  mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
  REPORT="$D.out/report.json"
  rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="lodash" \
       NPM_AUDIT_FIX_403="undici" NPM_AUDIT_FIX_NOISE_KB="$kb" run_bisect "$D")
  check "curation 403 (+${kb}KB): exit 0" "0" "$rc"
  reasons=$(field "$REPORT" '[.held_back[].reason] | join(",")')
  case "$reasons" in
    *audit-fix-failed*) ok "curation 403 (+${kb}KB): held back as audit-fix-failed" ;;
    *) bad "curation 403 (+${kb}KB): held back as audit-fix-failed" "got: $reasons" ;;
  esac
done

echo
echo "case 30: a FATAL ERESOLVE is held back even behind a pipe-buffer of output"
# The narrow fix for case 26 was `grep -v '^npm warn' | grep -q ERESOLVE`.
# `grep -q` exits at the first match; with pipefail on, the upstream grep then
# takes SIGPIPE and the pipeline returns 141, which is not 0 - so a fatal
# ERESOLVE classified as install-error and was NOT held back. Measured
# threshold: between 64 and 128 KB of trailing output.
for kb in 0 512; do
  D="$ROOT_WORK/c30_$kb"; make_fixture "$D"
  apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
  mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
  REPORT="$D.out/report.json"
  rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="lodash" \
       NPM_AUDIT_FIX_ERESOLVE_FATAL=1 NPM_AUDIT_FIX_NOISE_KB="$kb" run_bisect "$D")
  check "fatal eresolve (+${kb}KB): exit 0" "0" "$rc"
  reasons=$(field "$REPORT" '[.held_back[].reason] | join(",")')
  case "$reasons" in
    *audit-fix-failed*) ok "fatal eresolve (+${kb}KB): held back as audit-fix-failed" ;;
    *) bad "fatal eresolve (+${kb}KB): held back as audit-fix-failed" "got: $reasons" ;;
  esac
done

echo
echo "case B1: the base lockfile is blocked by curation -> cleared like the head, then bisected"
# active-monitoring-controller#369 (2026-10-19): master pinned versions curation
# now refuses, so the repair agent's baseline install 403'd and it aborted with
# "merge the PR that unblocks the base" - the PR it was dispatched to repair.
D="$ROOT_WORK/cB1"; make_fixture "$D"
BSHA=$(git -C "$D" rev-parse HEAD)
apply_prebisect_change "$D" "semver=7.5.1" "lodash=4.17.21" "left-pad=1.3.1"
( cd "$D" && git add -A && git -c user.email=t@t -c user.name=t commit -q -m "update with the curation unblock" )
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_CI_BLOCKED="semver@7.5.0" NPM_VERSIONS="semver=7.5.1;lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="left-pad" BASE_REF="$BSHA" run_bisect "$D" --base "$BSHA")
check "blocked base: exit 0 (it ran)" "0" "$rc"
check "blocked base: outcome" "culprits" "$(field "$REPORT" .outcome)"
check "blocked base: the real culprit is convicted" "left-pad" "$(field "$REPORT" '.culprits[0].name')"
check "blocked base: the innocent update is accepted" "lodash" "$(field "$REPORT" '[.accepted[].name] | join(",")')"
check "blocked base: the report says what clearing moved" "semver 7.5.0 7.5.1" "$(field "$REPORT" '.baseline.cleared[0] | "\(.name) \(.from) \(.to)"')"
check "blocked base: the unblocked package is no candidate" "0" "$(field "$REPORT" '[(.accepted + .culprits + .held_back)[] | select(.name=="semver")] | length')"
has "blocked base: says it cleared the baseline" "was blocked by curation; cleared by moving semver 7.5.0 -> 7.5.1" "$D.out/stderr.log"
check "blocked base: repaired tree keeps the unblock" "7.5.1" "$(jq -r '.packages["node_modules/semver"].version' "$D/package-lock.json")"
check "blocked base: repaired tree holds the culprit back" "1.3.0" "$(jq -r '.packages["node_modules/left-pad"].version' "$D/package-lock.json")"

echo
echo "case B2: the PR's only change is the unblock, and validation fails with it -> baseline-red"
D="$ROOT_WORK/cB2"; make_fixture "$D"
BSHA=$(git -C "$D" rev-parse HEAD)
apply_prebisect_change "$D" "semver=7.5.1"
( cd "$D" && git add -A && git -c user.email=t@t -c user.name=t commit -q -m "only the unblock" )
mkdir -p "$D.out"; REPORT="$D.out/report.json"
rc=$(NPM_CI_BLOCKED="semver@7.5.0" NPM_VERSIONS="semver=7.5.1" BAD_PKGS="semver" BASE_REF="$BSHA" run_bisect "$D" --base "$BSHA")
check "unblock only: exit 0" "0" "$rc"
check "unblock only: outcome baseline-red, not 'not a dependency issue'" "baseline-red" "$(field "$REPORT" .outcome)"
has "unblock only: says the unblock needs a fix" "only change is the curation unblock" "$D.out/stderr.log"

echo
echo "case B3: a block nothing in range can clear keeps the old error"
D="$ROOT_WORK/cB3"; make_fixture "$D"
BSHA=$(git -C "$D" rev-parse HEAD)
apply_prebisect_change "$D" "lodash=4.17.21"
( cd "$D" && git add -A && git -c user.email=t@t -c user.name=t commit -q -m "update" )
mkdir -p "$D.out"; REPORT="$D.out/report.json"
rc=$(NPM_CI_BLOCKED="semver@7.5.0" NPM_VERSIONS="lodash=4.17.21" BAD_PKGS="lodash" BASE_REF="$BSHA" run_bisect "$D" --base "$BSHA")
check "uncleared: exit 2" "2" "$rc"
has "uncleared: the base-blocked error" "is itself blocked by Artifactory curation" "$D.out/stderr.log"

echo
echo "case B4: an ordinary (unblocked) base is installed once before the trials, not twice"
D="$ROOT_WORK/cB4"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="left-pad" run_bisect "$D")
check "one baseline install: exit 0" "0" "$rc"
# The baseline phase ends at its first range check (`npm ls`); each trial
# then does its own restore. Before this, the baseline was installed twice.
check "one baseline install: npm ci runs once before the baseline checks" "1" "$(awk '/^ls /{exit} /^ci /{n++} END{print n+0}' "$NPM_CALLS")"
check "one baseline install: the bisect still convicts" "left-pad" "$(field "$REPORT" '.culprits[0].name')"

echo
echo "case B5: a later pass whose update moves nothing stops there, not at the 5-pass cap"
# Pass 1 moves semver 7.5.0 -> 7.5.1, which curation also blocks; pass 2's
# update moves nothing more. The early exit used to fire on pass 1 only.
D="$ROOT_WORK/cB5"; make_fixture "$D"
BSHA=$(git -C "$D" rev-parse HEAD)
apply_prebisect_change "$D" "lodash=4.17.21"
( cd "$D" && git add -A && git -c user.email=t@t -c user.name=t commit -q -m "update" )
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_CI_BLOCKED="semver@7.5.0;semver@7.5.1" NPM_VERSIONS="semver=7.5.1;lodash=4.17.21" BAD_PKGS="lodash" BASE_REF="$BSHA" run_bisect "$D" --base "$BSHA")
check "stuck on pass 2: exit 2" "2" "$rc"
check "stuck on pass 2: two clearing installs, restore_from's one, then the abnormal-exit re-sync" "4" "$(grep -c '^ci ' "$NPM_CALLS")"
check "stuck on pass 2: two updates, not five" "2" "$(grep -c '^update ' "$NPM_CALLS")"
has "stuck on pass 2: the base-blocked error" "is itself blocked by Artifactory curation" "$D.out/stderr.log"

echo
echo "case C1: two packages audit fix always moves together -> each settled alone, not split until the budget runs out"
# PERF-4728: each trial runs whole-tree npm audit fix. Updating lodash brings
# left-pad with it and the other way round, so no trial of one name ever has a
# one-name delta. Splitting requeued the same states until the budget was gone
# and everything was held with no culprit named. Now the first that cannot be
# tried alone is held, the other is tried with it reverted out, and the held
# one is retried alone once the queue is empty.
D="$ROOT_WORK/cc1"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" NPM_AUDIT_FIX_DRAGS="lodash>left-pad=1.3.1;left-pad>lodash=4.17.21" \
     BAD_PKGS="left-pad" run_bisect "$D" --budget-seconds 160 --validate-timeout 1)
check "pair: exit 0" "0" "$rc"
check "pair: outcome is not budget-exhausted" "culprits" "$(field "$REPORT" .outcome)"
check "pair: left-pad, the broken one, is the culprit" "left-pad" "$(field "$REPORT" '[.culprits[].name] | join(",")')"
check "pair: lodash accepted" "lodash" "$(field "$REPORT" '[.accepted[].name] | join(",")')"
check "pair: nothing left held as not-isolatable" "0" "$(field "$REPORT" '[.held_back[] | select(.reason=="not-isolatable")] | length')"
trials=$(field "$REPORT" '.trials | length')
[ "${trials:-99}" -le 8 ] && ok "pair: settled in a few trials ($trials)" || bad "pair: settled in a few trials" "took $trials"

echo
echo "case C1b: the same pair, but the other one breaks -> healthy left-pad is not blamed"
# A first version convicted whichever name failed alone twice first: with
# lodash at fault, left-pad - tried first - was named a culprit for nothing.
D="$ROOT_WORK/cc1b"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" NPM_AUDIT_FIX_DRAGS="lodash>left-pad=1.3.1;left-pad>lodash=4.17.21" \
     BAD_PKGS="lodash" run_bisect "$D" --budget-seconds 160 --validate-timeout 1)
check "pair, other at fault: exit 0" "0" "$rc"
check "pair, other at fault: lodash is the culprit" "lodash" "$(field "$REPORT" '[.culprits[].name] | join(",")')"
check "pair, other at fault: left-pad accepted" "left-pad" "$(field "$REPORT" '[.accepted[].name] | join(",")')"
check "pair, other at fault: nothing left held" "0" "$(field "$REPORT" '[.held_back[] | select(.reason=="not-isolatable")] | length')"

echo
echo "case C3: one-way - updating left-pad brings lodash, lodash alone is the fault -> lodash convicted, left-pad accepted"
# The co-mover gets its own trial before left-pad is tried again, so it is
# found on its own and left-pad's next delta is left-pad alone.
D="$ROOT_WORK/cc3"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" NPM_AUDIT_FIX_DRAGS="left-pad>lodash=4.17.21" \
     BAD_PKGS="lodash" run_bisect "$D" --budget-seconds 160 --validate-timeout 1)
check "one-way: exit 0" "0" "$rc"
check "one-way: lodash is the culprit" "lodash" "$(field "$REPORT" '[.culprits[].name] | join(",")')"
check "one-way: its copies are recorded" "node_modules/lodash" "$(field "$REPORT" '[.culprits[0].copies[].path] | join(",")')"
check "one-way: left-pad accepted" "left-pad" "$(field "$REPORT" '[.accepted[].name] | join(",")')"
check "one-way: nothing held as not-isolatable" "0" "$(field "$REPORT" '[.held_back[] | select(.reason=="not-isolatable")] | length')"

echo
echo "case C2: a trial's audit fix exits 1 with an npm error (E404) -> held back, not validated without its remediations"
# PERF-4728: exit 1 with a readable audit report used to pass as "vulnerabilities
# remain" whenever the classifier called the output a plain install-error.
# Two changed names: with one, the bisect convicts it from the baseline check
# alone and runs no trial.
D="$ROOT_WORK/cc2"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "semver=7.6.0"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;semver=7.6.0" NPM_AUDIT_FIX_E404=1 BAD_PKGS="__none__" run_bisect "$D")
check "audit e404: exit 0" "0" "$rc"
check "audit e404: lodash held back as audit-fix-failed" "audit-fix-failed" "$(field "$REPORT" '.held_back[] | select(.name=="lodash") | .reason')"
check "audit e404: not accepted" "0" "$(field "$REPORT" '[.accepted[] | select(.name=="lodash")] | length')"

# ==============================================================================
# Cases L1-L5: subdirectory projects, abnormal exits, empty deltas, file modes
# and signals - first fixed in the pewpew and active-monitoring copies.

echo
echo "case L1: run from a subdirectory project - git paths carry the prefix"
# The project may be a subdirectory listed in .github/dependency-update.json.
# `git show <sha>:<path>` and `git status --porcelain` are root-relative, so
# without the prefix the baseline read fails, and the project's own modified
# lockfile reads as a dirty file outside package-lock.json.
R="$ROOT_WORK/l1"; rm -rf "$R"; mkdir -p "$R"
make_fixture "$R/sub"; rm -rf "$R/sub/.git"
echo '{"name": "outer", "version": "1.0.0"}' > "$R/package.json"
( cd "$R" && git init -q . && git add -A && git -c user.email=t@t -c user.name=t commit -q -m init )
D="$R/sub"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" BAD_PKGS="left-pad" run_bisect "$D")
check "subdirectory: exit 0" "0" "$rc"
check "subdirectory: outcome" "culprits" "$(field "$REPORT" .outcome)"
check "subdirectory: left-pad convicted" "left-pad" "$(field "$REPORT" '[.culprits[].name] | join(",")')"
check "subdirectory: lodash accepted" "lodash" "$(field "$REPORT" '[.accepted[].name] | join(",")')"

echo
echo "case L2: an abnormal exit puts the PR's full lockfile back"
# npm ci fails on the first restore (to the baseline), after the PR's lockfile
# was read: exit 2. The tree must not be left on the baseline lockfile - or a
# trial's half-way one - for the agent's first checkpoint to save and push.
D="$ROOT_WORK/l2"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
cp "$D/package-lock.json" "$D.full.json"
mkdir -p "$D.out"; REPORT="$D.out/report.json"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
rc=$(NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" NPM_CI_FAIL=1 BAD_PKGS="__none__" run_bisect "$D")
check "abnormal exit: exit 2" "2" "$rc"
if cmp -s "$D/package-lock.json" "$D.full.json"; then ok "abnormal exit: lockfile is the PR's full lockfile again"; else bad "abnormal exit: lockfile is the PR's full lockfile again" "lodash at $(jq -r '.packages["node_modules/lodash"].version' "$D/package-lock.json")"; fi
check "abnormal exit: nothing else dirty" "package-lock.json" "$(cd "$D" && git status --porcelain -uall | sed -E 's/^.{3}//' | paste -sd, -)"
# node_modules is re-synced to that lockfile last; this fixture's ci always
# fails, so the re-sync is attempted, warned about, and the exit code stands.
check "abnormal exit: the last npm call re-syncs node_modules" "ci" "$(tail -n 1 "$NPM_CALLS" | cut -d' ' -f1)"
has "abnormal exit: a failed re-sync is warned about" "node_modules may not match package-lock.json" "$D.out/stderr.log"

echo
echo "case L3: a failing trial with no delta convicts nothing (fail-no-delta)"
# A flaky validate that fails only on its 3rd run: the baseline (1) and trial
# 1 {left-pad} (2) pass, left-pad is accepted; trial 2 {lodash} is not
# reproducible (npm update moves nothing), so its delta is empty, and its
# validate (3) fails; the final re-validation (4) passes. lodash is held as
# not-reproducible, not convicted: nothing it moved was installed.
D="$ROOT_WORK/l3"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
mkdir -p "$D.out"; REPORT="$D.out/report.json"; COUNT="$D.out/count"; : > "$COUNT"
cat > "$D.out/flaky.sh" <<FLAKY
#!/usr/bin/env bash
echo x >> "$COUNT"
[ "\$(wc -l < "$COUNT")" -ne 3 ]
FLAKY
rc=$( cd "$D" && NPM_VERSIONS="left-pad=1.3.1" "$RUNNER" "$SCRIPT" --validate "bash $D.out/flaky.sh" --report "$REPORT" >"$D.out/stderr.log" 2>&1; echo $? )
check "no delta: exit 0" "0" "$rc"
check "no delta: no culprits" "0" "$(field "$REPORT" '.culprits | length')"
check "no delta: lodash held as not-reproducible" "not-reproducible" "$(field "$REPORT" '.held_back[] | select(.name=="lodash") | .reason')"
check "no delta: the trial is recorded as fail-no-delta" "fail-no-delta" "$(field "$REPORT" '[.trials[] | select(.requested=="lodash") | .result] | join(",")')"
check "no delta: left-pad still accepted" "left-pad" "$(field "$REPORT" '[.accepted[].name] | join(",")')"

echo
echo "case L5: scripts that lost their executable bit do not read as a dirty tree"
# gh-aw restores .github from an artifact, which drops file modes: every
# tracked 755 script arrives 644. With modes compared, git status listed them
# and active-monitoring's 2026-11 bisect aborted at startup
# (FamilySearch/active-monitoring#105). A content edit to
# the same script must still abort, so the mode filter cannot hide real edits.
make_exec_fixture() { # make_exec_fixture <dir>: the usual fixture plus a committed 755 script
  make_fixture "$1"
  mkdir -p "$1/.github/scripts"; printf '#!/usr/bin/env bash\necho hi\n' > "$1/.github/scripts/tool.sh"
  chmod 755 "$1/.github/scripts/tool.sh"
  ( cd "$1" && git add -A && git -c user.email=t@t -c user.name=t commit -q -m "add an executable script" )
}
D="$ROOT_WORK/l5"; make_exec_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21"
chmod 644 "$D/.github/scripts/tool.sh"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" BAD_PKGS="lodash" run_bisect "$D")
check "mode-only: did not abort" "0" "$rc"
lacks "mode-only: no dirty-tree error" "working tree is dirty outside package-lock.json" "$D.out/stderr.log"
check "mode-only: still convicted the breaker" "lodash" "$(field "$REPORT" '.culprits[] | select(.name=="lodash") | .name')"

D="$ROOT_WORK/l5b"; make_exec_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21"
chmod 644 "$D/.github/scripts/tool.sh"; echo "echo edited" >> "$D/.github/scripts/tool.sh"
mkdir -p "$D.out"; NPM_CALLS="$D.out/calls.txt"; : > "$NPM_CALLS"; export NPM_CALLS
REPORT="$D.out/report.json"
rc=$(NPM_VERSIONS="lodash=4.17.21" BAD_PKGS="lodash" run_bisect "$D")
check "mode + content: aborted with exit 2" "2" "$rc"
has "mode + content: named the edited script" ".github/scripts/tool.sh" "$D.out/stderr.log"

echo
if [ -f "$REPO_ROOT/.github/scripts/dep-bisect.sh" ]; then
echo "case L4: a SIGTERM mid-validate puts the PR's full lockfile back (dep-bisect.sh)"
# Always the wrapper, whatever DEP_BISECT says: Node exits on SIGTERM without
# running dep-bisect.mjs's restore, so the wrapper is what restores. The
# baseline validate blocks (the tree is on the BASE lockfile then); the step
# is killed there, as a job timeout or a cancel would.
D="$ROOT_WORK/l4"; make_fixture "$D"
apply_prebisect_change "$D" "lodash=4.17.21" "left-pad=1.3.1"
cp "$D/package-lock.json" "$D.full.json"
mkdir -p "$D.out"; REPORT="$D.out/report.json"
( cd "$D" && NPM_VERSIONS="lodash=4.17.21;left-pad=1.3.1" exec bash "$REPO_ROOT/.github/scripts/dep-bisect.sh" \
    --validate "touch $D.out/started; sleep 60" --report "$REPORT" >"$D.out/stderr.log" 2>&1 ) &
pid=$!
for _ in $(seq 1 100); do [ -f "$D.out/started" ] && break; sleep 0.1; done
if cmp -s "$D/package-lock.json" "$D.full.json"; then bad "signal: the fixture reached the baseline validate on the base lockfile" "lockfile was still the PR's"; else ok "signal: the fixture reached the baseline validate on the base lockfile"; fi
kill -TERM "$pid"; wait "$pid"; rc=$?
check "signal: exit 143" "143" "$rc"
if cmp -s "$D/package-lock.json" "$D.full.json"; then ok "signal: lockfile is the PR's full lockfile again"; else bad "signal: lockfile is the PR's full lockfile again" "lodash at $(jq -r '.packages["node_modules/lodash"].version' "$D/package-lock.json")"; fi
check "signal: nothing else dirty" "package-lock.json" "$(cd "$D" && git status --porcelain -uall | sed -E 's/^.{3}//' | paste -sd, -)"
has "signal: says it was interrupted" "dep-bisect: interrupted" "$D.out/stderr.log"
pkill -f "touch $D.out/started; sleep 60" 2>/dev/null || true
else
  echo
  echo "case L4: skipped - no dep-bisect.sh wrapper in this repo"
fi

printf 'passed %d, failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
