#!/usr/bin/env node
// Deterministic bisect for the shared dependency-update procedure (PERF-4551,
// ported from bash under PERF-4677).
//
// Why this exists: this used to be prose (rule 6 of shared/dependency-update.md)
// - a stateful loop (restore baseline, maintain an accepted set and a work
// queue of package subsets, trial-and-split on failure) described in English
// for an agent to execute by hand. Three rounds of review found a distinct
// algorithm defect in it almost every round: a missing state reset between
// trials, a loop invariant violated (work silently dropped from the queue), a
// missing precondition (baseline never validated before attribution started),
// trial state that didn't match what actually failed (audit fix never
// replayed), and a fix that could silently vanish from the final lockfile.
// That is the standard defect taxonomy for an untested loop. This script is
// the fix: the algorithm executes, its decisions are unit-tested as functions
// (.github/tests/dep-bisect.test.mjs), and the whole CLI is tested end to end
// against a real git repo with npm stubbed (.github/tests/dep-bisect.test.sh).
//
// Why JavaScript: it began as bash, and the bugs found in it after the
// algorithm settled were shell-semantics bugs - `set -e` not firing on a
// command substitution, `grep -q` under `pipefail` returning 141 and
// misclassifying a curation 403, a `for` loop masking an earlier failure. The
// state is structured data (accepted set, work queue, trial log), so it lives
// in objects here instead of a JSON scratch file threaded through `jq`. git and
// npm are still called exactly as the bash called them.
//
// Scope: this script runs ONLY after an in-range update + audit fix has
// already been applied and the validate command has failed on it. It does not
// perform the update itself - it discovers what changed by diffing the
// current lockfile against a known-good baseline, which is what closes the
// "how does the bisect know what to bisect" gap without needing to be told.
//
// Two shapes of caller, one flag:
//   - the failing lockfile is UNCOMMITTED in the working tree: the baseline is
//     HEAD (the default) - nothing has been committed, so HEAD is exactly the
//     pre-update state.
//   - the failing lockfile is COMMITTED on a draft pull-request branch (the
//     repair agent's case): HEAD *is* the failure, so the baseline must be the
//     PR's base - pass `--base origin/<default-branch>`. Whatever ref is given
//     must already be fetched; this script does not talk to the network.
//
// Invariants (asserted at runtime, not just documented - this is the point):
//   I1 - every trial starts from a lockfile byte-identical to a previously
//        validated-green state; never tested on top of a failure.
//   I2 - every trial's outcome is attributed to its ENTIRE lockfile delta
//        versus that green state, never just the requested subset - this is
//        what makes a transitive knock-on or an audit-fix move attributable
//        at all, instead of silently vanishing.
//   I3 - every package name in the initial changed set ends in exactly one
//        bucket: accepted, culprits, or held_back{reason}. Checked at exit;
//        a violation is a hard exit 2 with an accounting dump. This is the
//        executable form of the exact property review kept finding broken.
//   I4 - install failures never convict. Only a validate-command failure can
//        produce a culprit; a 403/ERESOLVE/network failure becomes held_back
//        with the raw log - an unrecognized failure mode degrades to a safe
//        hold, never a false conviction.
//   I5 - package.json (root and every workspace) is unchanged, and every
//        root direct dependency's resolved version still satisfies its
//        declared range, at every trial/restore cycle - the same check rule
//        3 performs for its own npm audit fix pass, run again here since a
//        trial's audit fix can hit the identical failure mode.
//
// Usage:
//   node dep-bisect.mjs --validate <cmd> --report <path>
//                       [--base <git-ref>] [--budget-seconds <n>]
//                       [--validate-timeout <n>]
//
// There is no --exclude: every package in the delta is a candidate. What may be
// updated at all was already decided by package.json's declared ranges, upstream
// of this script, and nothing here gets a second opinion about it.
//
// Exit 0: a report was written to --report and is authoritative (read its
//         "outcome" field). Exit 2: could not complete at all, or an
//         internal invariant failed - a report may still have been written
//         with outcome "aborted", but treat exit 2 as the primary signal.
//
// Dependency-free on purpose: `node:` imports only, so it does not care what
// the project installs. Needs git, npm, bash (for the validate command) and
// GNU `timeout` - no jq. Importing this module runs nothing; main() runs only
// when it is executed. The workflow calls it through dep-bisect.sh, a wrapper
// kept so the call in .github/workflows/ never has to change, and which puts
// the PR's lockfile back when the step is signalled.
//
// Copied from fs-eng/perfqa-update's .github/scripts/dep-bisect.mjs
// (fs-eng/perfqa-update#33: PERF-4677, PERF-4759, PERF-4728, the lockfile
// repair of PERF-4829, the exact-pin revert and pin groups of
// PERF-5018/PERF-4830, and fs-eng/perfqa-update#34: the coupling groups of
// PERF-4830). Identical below this header, as is
// FamilySearch/active-monitoring's copy: keep it that way, so a fix ports by copying.
// The curation paths are inert here (this repo installs from
// registry.npmjs.org) but stay.
import { accessSync, closeSync, constants as fsConstants, existsSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const LOCKFILE = "package-lock.json";
const USAGE = `Usage: dep-bisect.mjs --validate <cmd> --report <path> [--base <git-ref>]
                      [--budget-seconds <n>] [--validate-timeout <n>]`;
const NOT_REPRODUCIBLE_ON_PASS = "the PR moved this but npm update <name> produces no lockfile change for it - a nested transitive, or a removal - so it is not in the accepted set";
const NOT_REPRODUCIBLE_NO_DELTA = "this trial's lockfile matched the already-validated accepted set, so the failure cannot be attributed to it - most likely a flaky validate";
const NOT_REPRODUCIBLE_ON_FAIL = "the PR moved this but npm update <name> produces no lockfile change for it - a nested transitive, or a removal - so this failing trial could not attribute it either way";

// Thrown to stop the run with an exit status; main() turns it into one. The
// bash version called `exit 2` from wherever it was, which is the same thing.
class BisectExit extends Error {
  constructor (code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

function log (text) { process.stderr.write(`${text}\n`); }

function die (...lines) {
  for (const line of lines) { log(line); }
  throw new BisectExit(2);
}

// ---------------------------------------------------------------------------
// Pure helpers. Everything from here to the I/O section is exported for the
// node:test unit tests and touches no file, process or clock.

// Codepoint order, which is what jq's sort/unique produced. The bash also
// piped the name list through sort(1), whose order follows the locale; this is
// the same order under LC_ALL=C, and the same order on every machine.
export function byCodepoint (a, b) {
  if (a < b) { return -1; }
  return a > b ? 1 : 0;
}

export function uniqueSorted (items) {
  return [...new Set(items)].sort(byCodepoint);
}

// What `out=$(cmd)` stored: the output with its trailing newlines removed.
export function trimTrailingNewlines (text) {
  return text.replace(/\n+$/, "");
}

function lines (text) {
  return text.split("\n");
}

// The last 40 lines, as `tail -n 40` did - the bound on every log_excerpt in
// the report and in the issues filed from it.
export function logExcerpt (text) {
  const trimmed = trimTrailingNewlines(text);
  if (trimmed === "") { return ""; }
  return lines(trimmed).slice(-40).join("\n");
}

// Curation's own wording, which is what restore_from and the blocked-baseline
// clearing act on (a bare E403 is also what an expired token returns). Tested
// line by line, as awk did: a `[^ ]*` must not reach across a newline.
export function isCurationBlock (output) {
  return lines(output).some((line) => /blocked by [^ ]* ?packages curation/.test(line) || /blocked by.*curation service/.test(line));
}

// One pass over npm's output, with this precedence: any curation sign wins,
// then a fatal ERESOLVE, then the catch-all. The bash version used one awk
// pass to escape a SIGPIPE trap in a chain of `grep -q`; the precedence is the
// part that matters and it is unchanged.
//
// `npm warn`/`npm notice` lines are skipped for ERESOLVE only: npm recovers
// from `npm warn ERESOLVE overriding peer dependency`, so treating it as a
// failure held back every trial. Curation must still see notice lines,
// because curation's own claim is only ever printed on one.
//
// actions/update/install.sh keeps a deliberately stricter sibling of this,
// and dependency-update.mjs a different one (it separates http-403); they are
// not interchangeable.
export function classifyInstallFailure (output) {
  let curation = false;
  let eresolve = false;
  for (const line of lines(output)) {
    if (/E403|403 Forbidden/.test(line) || /blocked by.*curation/.test(line)) { curation = true; }
    if (!/^npm (warn|notice)/.test(line.toLowerCase()) && /ERESOLVE/.test(line)) { eresolve = true; }
  }
  if (curation) { return "curation-403"; }
  if (eresolve) { return "eresolve"; }
  return "install-error";
}

// Package names from npm's 403 tarball URLs. The optional (@scope/) group is
// load-bearing: real registry paths keep the scope in the directory and use
// the BARE name after /-/ (/@fs/zion/-/zion-2.0.0.tgz), and without the group
// the name came out as "zion", never matched the subset name "@fs/zion", and
// the curation retry burned every pass holding the whole subset back.
export function curationTarballNames (output) {
  const names = [];
  for (const line of lines(output)) {
    for (const match of line.matchAll(/\/(@[^/ ]+\/)?[^/ ]+\/-\/[^ ]+\.tgz/g)) {
      names.push(match[0].slice(1).replace(/\/-\/.*$/, ""));
    }
  }
  return uniqueSorted(names);
}

// Both line forms, as in install.sh: npm prints a notice per blocked version
// but only one 403 tarball line, so the tarball alone names one package of
// many.
export function curationBlockedNames (output) {
  const fromNotices = [];
  for (const line of lines(output)) {
    for (const match of line.matchAll(/npm notice package ([^ :]+):[^ ]+ download was blocked/g)) {
      fromNotices.push(match[1]);
    }
  }
  return uniqueSorted([...curationTarballNames(output), ...fromNotices]);
}

// lock entries that are real installs: resolved, and not a workspace link.
function isRealEntry (entry) {
  return entry !== null && typeof entry === "object"
    && entry.resolved !== undefined && entry.resolved !== null && entry.resolved !== false
    && (entry.link === undefined || entry.link === null || entry.link === false);
}

// old lockfile, new lockfile (parsed) -> [{path,name,from,to}] for every
// changed, real (non-workspace, resolved) node_modules entry. An added entry
// has from:null, a REMOVED one to:null.
//
// Built from the union of both key sets, not the new file's keys alone. A
// dedup or an audit remediation that deletes a package is a real lockfile
// change, and iterating only the new keys made those invisible: a diff whose
// only change was a removal came back empty, which the caller reports as
// "package-lock.json is unchanged - not a dependency issue" and aborts the
// repair; and per-trial, a removal of an already-terminal entry went
// unnoticed, so the trial validated against a lockfile that had silently
// dropped it and the blame landed on whatever else was in the subset.
export function lockDelta (oldLock, newLock) {
  const oldPackages = oldLock?.packages ?? {};
  const newPackages = newLock?.packages ?? {};
  const delta = [];
  for (const key of uniqueSorted([...Object.keys(oldPackages), ...Object.keys(newPackages)])) {
    if (!key.startsWith("node_modules/")) { continue; }
    const before = isRealEntry(oldPackages[key]) ? oldPackages[key] : null;
    const after = isRealEntry(newPackages[key]) ? newPackages[key] : null;
    if (before === null && after === null) { continue; }
    const from = before === null ? null : (before.version ?? null);
    const to = after === null ? null : (after.version ?? null);
    if (from === to) { continue; }
    delta.push({ path: key, name: key.split("node_modules/").at(-1), from, to });
  }
  return delta;
}

export function deltaNames (delta) {
  return uniqueSorted(delta.map((entry) => entry.name));
}

// The first half rounds down, so a single name lands in the second half.
//
// With a ledger, the cut falls between coupling groups (couplingGroups), never
// through one: npm cannot move a member without the rest, so a half holding
// part of a group moves nothing for that part - held not-reproducible - and
// the half holding the rest cannot be repaired against it (PERF-4830). Names
// stay in their order; the first half takes whole groups up to half the
// names, and at least one. A subset that is one group already is returned
// whole, registered as a pin group so its caller settles it as one unit.
export function splitIntoTwo (names, ledger = null) {
  if (ledger === null || ledger.unitOf.size === 0) {
    const half = Math.floor(names.length / 2);
    return [names.slice(0, half), names.slice(half)];
  }
  const units = [];
  const index = new Map();
  for (const name of names) {
    const unit = ledger.unitOf.get(name) ?? name;
    if (!index.has(unit)) { index.set(unit, units.length); units.push([]); }
    units[index.get(unit)].push(name);
  }
  if (units.length === 1) {
    registerUnit(ledger, names);
    return [names];
  }
  const target = Math.floor(names.length / 2);
  let cut = 1;
  let taken = units[0].length;
  while (cut < units.length - 1 && taken + units[cut].length <= target) { taken += units[cut].length; cut++; }
  return [units.slice(0, cut).flat(), units.slice(cut).flat()];
}

// The changed names npm can only move together (PERF-4830). B goes with A when
// B cannot move without A, which is when npm will not make B's move on its
// own: the base's A declares a range for B that the head's B does not meet
// (an exact pin both ways, as vitest and @vitest/coverage-v8 or the @tiptap
// family pinning @tiptap/core; a package pinning its platform binaries, as
// next and @next/swc-*; or a B the PR removed), or B is new in the head and
// there only for the head's A. A trial of B alone would move nothing for it
// and hold it not-reproducible, and every later trial of A would fail its
// repair against that hold (ppaas-controller#559). The other direction - the
// head's A needs a newer B its base range also admits - is no coupling: B
// can be tried alone, and `npm update A` pulls B along. An edge already unmet
// on its own side is one npm lives with, and couples nothing. Returns the
// connected components, each sorted, singletons included; a chain links
// names that need not move together, and a group that fails is held whole.
export function couplingGroups (basePackages, headPackages, names) {
  const wanted = new Set(names);
  const root = new Map(names.map((name) => [name, name]));
  const find = (name) => {
    let at = name;
    while (root.get(at) !== at) { root.set(at, root.get(root.get(at))); at = root.get(at); }
    return at;
  };
  const union = (a, b) => {
    const [ra, rb] = [find(a), find(b)];
    if (ra !== rb) { root.set(byCodepoint(ra, rb) < 0 ? rb : ra, byCodepoint(ra, rb) < 0 ? ra : rb); }
  };
  const changedEdges = (key, entry) => {
    const name = key.split("node_modules/").at(-1);
    if (isPackageRoot(key) || !isRealEntry(entry) || !wanted.has(name)) { return []; }
    return dependencyNames(key, entry).filter((dep) => dep !== name && wanted.has(dep)).map((dep) => ({ name, dep, range: declaredRange(key, entry, dep) }));
  };
  // The base's A pins B where the head's B no longer meets it, or B is gone.
  for (const [key, entry] of Object.entries(basePackages)) {
    for (const { name, dep, range } of changedEdges(key, entry)) {
      if (fitsRange(basePackages, resolveIn(basePackages, key, dep), range) !== true) { continue; }
      const there = resolveIn(headPackages, key, dep);
      if (there === null ? edgeKind(key, entry, dep)?.optional !== true : fitsRange(headPackages, there, range) === false) { union(name, dep); }
    }
  }
  // B is new in the head and there for the head's A.
  for (const [key, entry] of Object.entries(headPackages)) {
    for (const { name, dep, range } of changedEdges(key, entry)) {
      if (edgeKind(key, entry, dep)?.optional === true) { continue; }
      if (fitsRange(headPackages, resolveIn(headPackages, key, dep), range) !== true) { continue; }
      if (resolveIn(basePackages, key, dep) === null) { union(name, dep); }
    }
  }
  const groups = new Map();
  for (const name of names) { groups.set(find(name), [...(groups.get(find(name)) ?? []), name]); }
  return [...groups.values()].map((group) => uniqueSorted(group));
}

// The one-way needs couplingGroups leaves apart: A needs B when the head's A
// declares a range for B that the base's B does not meet, so B can move
// without A but A cannot move without B (`npm update A` pulls B along). Kept
// so that once B is held or convicted at its baseline version, every A that
// needs it is settled without a trial (holdStranded) - otherwise each one
// fails its repair in a trial of its own, and a hub like @aws-sdk/core with
// twenty dependents spends the budget on them. Name -> sorted names; `edges`,
// when given, gets each need's declared ranges and whether it is a peer, under
// "<name> -> <dep>", so holdStranded can tell a need the repair can still meet
// by nesting another accepted copy from one it cannot.
export function oneWayNeeds (basePackages, headPackages, names, edges = null) {
  const wanted = new Set(names);
  const needs = new Map();
  for (const [key, entry] of Object.entries(headPackages)) {
    const name = key.split("node_modules/").at(-1);
    if (isPackageRoot(key) || !isRealEntry(entry) || !wanted.has(name)) { continue; }
    for (const dep of dependencyNames(key, entry)) {
      if (dep === name || !wanted.has(dep)) { continue; }
      const range = declaredRange(key, entry, dep);
      if (fitsRange(headPackages, resolveIn(headPackages, key, dep), range) !== true) { continue; }
      const before = resolveIn(basePackages, key, dep);
      if (before !== null && fitsRange(basePackages, before, range) === false) {
        needs.set(name, uniqueSorted([...(needs.get(name) ?? []), dep]));
        if (edges !== null) { edges.set(`${name} -> ${dep}`, [...(edges.get(`${name} -> ${dep}`) ?? []), { range, peer: peerKind(entry, dep) }]); }
      }
    }
  }
  return needs;
}

// Before a trial: a name whose new version needs (oneWayNeeds) another name now
// convicted, or held at its baseline for good, cannot move, so it is held as
// lockfile-unrepairable without spending a trial to find that out - and with
// it the rest of its unit, when the subset is a pin group, since those move
// only together. Returns what is left to try. A hold the pin-partner take-back
// may still undo (PIN_PARTNER_REASONS: the name only could not be tried alone)
// is not for good, unless it is one of these, whose cause is not going away
// (and these are never taken back: pinPartners), or nothing is left to reopen
// it: the take-back is spent once a name is in pinRetried, and a not-isolatable
// hold is reopened by retryNotIsolatable only until it is in isolationRetried -
// which is how settlePinGroupFail leaves a failed coupling group, so a hub held
// in one still settles what needs it without a trial each.
//
// A need the repair can still meet does not strand: where `accepted` (the
// accepted lockfile's packages) has an install of the needed name in every
// range the edge declares, and no copy declares it as a peer, the repair
// nests that install under the one that needs it (brokenEdges' standIn), so
// the name can move. A peer is never nested, so a peer need still strands.
//
// Repeats on what is left until a pass holds nothing: a name held here is held
// for good (stranded), so a name that needs it - a -> b -> a convicted core,
// or a partner held from outside the subset - is caught by the next pass
// rather than sent to a trial that can only fail its repair.
export function holdStranded (ledger, subset, accepted = null) {
  const final = (entry) => !PIN_PARTNER_REASONS.has(entry.reason) || ledger.stranded.has(entry.name)
    || (ledger.pinRetried.has(entry.name) && (entry.reason !== "not-isolatable" || ledger.isolationRetried.has(entry.name)));
  const settledAtBase = (name) => ledger.culprits.find((entry) => entry.name === name)
    ?? ledger.held_back.find((entry) => entry.name === name && final(entry));
  const nestable = (name, dep) => {
    const declared = ledger.needEdges?.get(`${name} -> ${dep}`) ?? [];
    return accepted !== null && declared.length > 0
      && declared.every(({ range, peer }) => peer === null && standIn(accepted, dep, range, null) !== null);
  };
  const blocks = new Map();
  for (const name of subset) {
    const blocker = (ledger.needs.get(name) ?? []).filter((dep) => !nestable(name, dep)).map(settledAtBase).find((entry) => entry !== undefined);
    if (blocker !== undefined) { blocks.set(name, blocker); }
  }
  if (blocks.size === 0) { return subset; }
  // Each stranded name -> the blocked name it is stranded through: itself, or
  // the member of its unit that is blocked. Its whole unit goes with it, in
  // this subset or not, even when the subset holds other units too - pulling
  // only the blocked name out would leave partners that cannot move without
  // it, the split this exists to prevent (PERF-4830).
  const follows = new Map([...blocks.keys()].map((name) => [name, name]));
  const [first] = blocks.keys();
  if (subset.length > 1 && ledger.pinGroups.has(subset.join(","))) {
    for (const name of subset) { if (!follows.has(name)) { follows.set(name, first); } }
  }
  for (const name of blocks.keys()) {
    for (const member of ledger.unitOf.get(name)?.split(",") ?? []) {
      if (!follows.has(member) && !isTerminal(ledger, member)) { follows.set(member, name); }
    }
  }
  const stranded = [...follows.keys()];
  for (const name of stranded) {
    ledger.stranded.add(name);
    const why = follows.get(name);
    const by = blocks.get(why);
    const reason = ledger.culprits.includes(by) ? "convicted" : `held back: ${by.reason}`;
    const via = why === name ? "" : `, and it moves only together with ${why}, which does`;
    hold(ledger, name, "lockfile-unrepairable", `its new version needs ${by.name}'s new version${via}, and ${by.name} stays at baseline (${reason}), so it cannot move`);
  }
  log(`dep-bisect: held without a trial, needing a package held at baseline: ${stranded.join(", ")}`);
  return holdStranded(ledger, subset.filter((name) => !follows.has(name)), accepted);
}

// Paths `git status --porcelain` lists, other than the lockfile itself. -uall
// on the caller's side is what makes these files rather than directories.
// Porcelain paths are root-relative even when scoped with `-- .`, so
// from a subdirectory project the lockfile is `<prefix>package-lock.json`
// (`git rev-parse --show-prefix`: "" at the root, "<dir>/" below it).
export function dirtyPathsFromPorcelain (porcelain, prefix = "") {
  return lines(porcelain)
    .filter((line) => line !== "")
    .map((line) => line.slice(3))
    .filter((p) => p !== `${prefix}${LOCKFILE}`);
}

// `npm ls --json --depth=1` stdout -> the root direct dependencies npm marks
// `invalid` (resolved outside their declared range), or null when the output
// cannot be read at all. null is not a pass: holding a subset back costs a
// week, publishing an out-of-range lockfile is what this exists to stop.
//
// Asking npm covers every declared section (optional and peer included) and
// needs no semver implementation - the same check as dependency-update.mjs's
// outOfRangeDirectDeps(). A declared-but-absent optional dependency reports no
// `invalid` at all, so it is not a false positive.
//
// Also each workspace's own direct dependencies (the children of an
// entry whose `resolved` is `file:...`), named `<dep> (in <workspace>)`, as
// dependency-update.mjs does. At depth 0 npm flags only hoisted copies, so a
// trial's audit fix could leave a workspace's nested copy out of range and
// the bisect would accept what the update script rejects. A child that is the
// hoisted copy already flagged at the top level is not counted twice.
export function rangeViolationsFromLs (stdout) {
  if (stdout.trim() === "") { return null; }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) { return null; }
  const deps = parsed.dependencies ?? {};
  if (typeof deps !== "object" || Array.isArray(deps)) { return null; }
  const names = [];
  for (const [name, info] of Object.entries(deps)) {
    if (typeof (info ?? {}).invalid === "string") { names.push(name); }
    if (typeof info?.resolved !== "string" || !info.resolved.startsWith("file:")) { continue; }
    for (const [dep, child] of Object.entries(info.dependencies ?? {})) {
      if (typeof (child ?? {}).invalid !== "string") { continue; }
      if (deps[dep]?.invalid === child.invalid && deps[dep]?.version === child.version) { continue; }
      names.push(`${dep} (in ${name})`);
    }
  }
  return names;
}

// Only violations the baseline did not already have count. A range someone
// hand-narrowed without reinstalling leaves the repo out of range before
// anything here runs; dependency-update.mjs makes the same allowance
// (newOutOfRangeDirectDeps).
export function newRangeViolations (current, atBaseline) {
  return current.filter((name) => !atBaseline.has(name));
}

// --- the ledger: every decision the bisect makes lands here ----------------
// accepted/culprits/held_back/trials are the report's buckets; queue is the
// FIFO of subsets (arrays of names) still to try.
export function newLedger (changed) {
  return { changed, accepted: [], culprits: [], held_back: [], trials: [], queue: [], timedOutOnce: new Set(), failedWithCoMovers: new Map(), isolationRetried: new Set(), failedDeltas: new Set(), retrying: new Map(), pinGroups: new Set(), unitOf: new Map(), needs: new Map(), needEdges: new Map(), stranded: new Set(), pinRetried: new Set(), pinGroupInstallRetried: new Set() };
}

export function isTerminal (ledger, name) {
  return [ledger.accepted, ledger.culprits, ledger.held_back].some((bucket) => bucket.some((entry) => entry.name === name));
}

// Names already settled by an earlier trial's wider delta, or already
// held/convicted, are dropped before a subset is tried.
//
// A pin group that loses a member this way is still a pin group: its key is
// the joined names, so without carrying it over the shorter subset would fail
// down the split path and pull apart the members it exists to keep together
// (summersjc on #33). Its co-mover history and install retry come with it, so
// neither runs twice. A group pruned to one name is that name alone, and is
// settled as one.
export function pruneSubset (ledger, subset) {
  const pruned = subset.filter((name) => !isTerminal(ledger, name));
  const key = subset.join(",");
  if (pruned.length > 1 && pruned.length < subset.length && ledger.pinGroups.has(key)) {
    const prunedKey = pruned.join(",");
    ledger.pinGroups.add(prunedKey);
    const tried = ledger.failedWithCoMovers.get(key);
    if (tried !== undefined && !ledger.failedWithCoMovers.has(prunedKey)) { ledger.failedWithCoMovers.set(prunedKey, new Set(tried)); }
    if (ledger.pinGroupInstallRetried.has(key)) { ledger.pinGroupInstallRetried.add(prunedKey); }
  }
  return pruned;
}

export function queuePush (ledger, subset) {
  if (subset.length > 0) { ledger.queue.push(subset); }
}

// One name on its own, unless it is already queued on its own: a repeat would
// only run the same trial twice.
export function queueAlone (ledger, name) {
  if (!ledger.queue.some((queued) => queued.length === 1 && queued[0] === name)) { ledger.queue.push([name]); }
}

// Names npm can only move together, made one unit: a pin group, so a failure
// settles them as one, and each member's unitOf, so no later split cuts
// through them (PERF-4830). A unit only ever grows: the names join the units
// they already belong to, and every member of the merged unit points at it -
// so registering what is left of one (its other members settled) keeps the
// whole, and a take-back that pairs one member with another name pulls that
// name into the whole unit instead of splitting the member off from its
// partners. The pin group is the names as given: that is what was tried.
export function registerUnit (ledger, names) {
  ledger.pinGroups.add(names.join(","));
  const merged = uniqueSorted([...names, ...names.flatMap((name) => ledger.unitOf.get(name)?.split(",") ?? [])]);
  for (const name of merged) { ledger.unitOf.set(name, merged.join(",")); }
}

// A subset completed to whole units as it is popped: every member of its units
// that is not settled and is still waiting in another queued subset joins it,
// and leaves that subset, so it neither runs apart from its unit nor twice. A
// unit can grow after a subset of it was queued (a take-back merges units), and
// the queue keeps the subsets as they were queued; completing them here keeps
// "no trial runs part of a unit while the rest waits" in one place, whichever
// path grew the unit (PERF-4830).
export function expandToUnits (ledger, subset) {
  const waiting = uniqueSorted(subset.flatMap((name) => ledger.unitOf.get(name)?.split(",") ?? []))
    .filter((name) => !subset.includes(name) && !isTerminal(ledger, name) && ledger.queue.some((queued) => queued.includes(name)));
  if (waiting.length === 0) { return subset; }
  ledger.queue.splice(0, ledger.queue.length, ...ledger.queue.map((queued) => queued.filter((name) => !waiting.includes(name))).filter((queued) => queued.length > 0));
  log(`dep-bisect: completing ${subset.join(",")} with the rest of its unit still queued: ${waiting.join(", ")}`);
  return uniqueSorted([...subset, ...waiting]);
}

// A subset that is all of one unit, or what is left of one, is settled as a
// pin group: registered here, before the trial, so a failure settles it whole
// at once instead of handing it to splitIntoTwo, which can only queue the same
// subset again - a trial for nothing, two for an install failure.
export function registerIfOneUnit (ledger, subset) {
  if (subset.length < 2 || ledger.pinGroups.has(subset.join(","))) { return; }
  const unit = ledger.unitOf.get(subset[0]);
  if (unit !== undefined && subset.every((name) => ledger.unitOf.get(name) === unit)) { registerUnit(ledger, subset); }
}

// queueAlone for a name that may belong to a unit: it goes with the rest of
// its unit not yet settled, as one subset, since a member npm cannot move
// alone would move nothing for it in a trial of its own and be held
// not-reproducible - the loss ppaas-controller#559 had (PERF-4830). Not
// queued twice.
export function queueUnit (ledger, name) {
  const unit = ledger.unitOf.get(name);
  const members = unit === undefined ? [name] : unit.split(",").filter((member) => member === name || !isTerminal(ledger, member));
  if (members.length === 1) { queueAlone(ledger, name); return; }
  registerUnit(ledger, members);
  if (!ledger.queue.some((queued) => queued.join(",") === members.join(","))) { ledger.queue.push(members); }
}

// The changed-set entry for a name, so a held_back record carries the versions
// an issue title needs ("<pkg> <from> -> <to> held back: <reason>"). Nulls
// only when the name genuinely is not in the changed set.
//
// The top-level copy when both it and a nested one moved: lockDelta sorts by
// key, so node_modules/a/node_modules/b would otherwise come first, and the
// repair agent checks a culprit's re-apply at this `path` - `npm update b`
// moves the top-level copy, so a nested path reads as "did not move".
function changedEntry (entries, name) {
  return entries.find((entry) => entry.name === name && entry.path === `node_modules/${name}`)
    ?? entries.find((entry) => entry.name === name)
    ?? { name, from: null, to: null };
}

export function heldBackEntry (ledger, name, reason, detail = "") {
  return { ...changedEntry(ledger.changed, name), reason, detail };
}

export function hold (ledger, name, reason, detail) {
  ledger.held_back.push(heldBackEntry(ledger, name, reason, detail));
}

export function holdUnsettled (ledger, names, reason, detail) {
  for (const name of names) {
    if (!isTerminal(ledger, name)) { hold(ledger, name, reason, detail); }
  }
}

function recordTrial (ledger, n, subset, result, delta) {
  ledger.trials.push(delta === undefined
    ? { n, requested: subset.join(","), result }
    : { n, requested: subset.join(","), delta, result });
}

// `npm update` failed (after the curation retries). I4: an install failure
// never convicts. A curation refusal holds whatever it did not already name;
// anything else splits the subset until a single name can be held with its log.
export function settleUpdateFailure (ledger, n, subset, kind, updateLog) {
  if (kind === "curation-403") {
    holdUnsettled(ledger, subset, "curation-403", "blocked by curation");
    recordTrial(ledger, n, subset, "curation-403");
    return;
  }
  // A pin group (settleRepairFailure) is one unit, as a single name is: its
  // halves only rerun the trials that formed it, whose members have spent
  // their one take-back, so splitting it on a registry blip would lose an
  // innocent pair for good. It gets one more try whole, as a timeout does,
  // then is held whole.
  const group = subset.length > 1 && ledger.pinGroups.has(subset.join(","));
  if (group && !ledger.pinGroupInstallRetried.has(subset.join(","))) {
    ledger.pinGroupInstallRetried.add(subset.join(","));
    queuePush(ledger, subset);
  } else if (subset.length === 1 || group) {
    holdUnsettled(ledger, subset, "install-failed", logExcerpt(updateLog));
  } else {
    for (const half of splitIntoTwo(subset, ledger)) { queuePush(ledger, half); }
  }
  recordTrial(ledger, n, subset, kind ?? "install-error");
}

// The trial's lockfile could not be made one npm would install once the
// settled packages were reverted - a package the subset moved needs a settled
// one the accepted set cannot give it - or `npm ci` refused the repaired one.
// Nothing was validated, so I4 applies as it does to a failed install: it
// never convicts. A single name is held with what broke; a wider subset is
// split, since the name that needs the settled package may be in either half,
// and the other half can still be accepted.
//
// Except where the settled package is only held, and held for a reason that
// says nothing against it (PERF-4830). Packages that each need the other's new
// version cannot be settled apart: @puppeteer/browsers cannot move without
// the puppeteer-core that pins it, so its own trial moves nothing and holds it
// as not-reproducible, and puppeteer-core's trial then has to revert it under
// a pin it no longer meets. Held there, an innocent, green pair was lost, and
// nothing ever tried them together. So the held partner - named by `edges`,
// the "<from> -> <name>" dependencies the repair could not satisfy, an exact
// pin or a range the partner's accepted version falls outside, both coupling
// the pair the same way, so both are taken on purpose - is taken
// back and tried in one subset with the name that needs it: a pin group,
// which settleFail treats as one unit. Each name is taken back at most once,
// which bounds it to one extra trial per group. A convicted partner is never
// taken back - its old version is the accepted one for good - and neither is
// a hold that is itself evidence (curation, an install or audit failure, a
// timeout): only one that says the name could not be tried alone.
const PIN_PARTNER_REASONS = new Set(["not-reproducible", "lockfile-unrepairable", "not-isolatable"]);

export function settleRepairFailure (ledger, n, subset, detail, edges = []) {
  const unit = subset.length === 1 || ledger.pinGroups.has(subset.join(","));
  // A partner comes back with the rest of its unit still held for a reason the
  // take-back may undo: npm moves it only together with them, so taken back
  // alone it would move nothing and cost a trial (PERF-4830). And with the
  // members of its unit still waiting in another queued subset: left there,
  // they would run first (the queue is FIFO) without the partner, the split
  // units exist to prevent. They were never held, so they take nothing back.
  const unitMembers = unit
    ? uniqueSorted(pinPartners(ledger, subset, edges).flatMap((name) => ledger.unitOf.get(name)?.split(",") ?? [name]))
    : [];
  const partners = unitMembers.filter((name) => canTakeBack(ledger, subset, name));
  if (partners.length > 0) {
    for (const name of partners) {
      const entry = ledger.held_back.find((held) => held.name === name && PIN_PARTNER_REASONS.has(held.reason));
      ledger.held_back.splice(ledger.held_back.indexOf(entry), 1);
      ledger.pinRetried.add(name);
      // holdQueued puts it back as it was if the budget runs out first.
      ledger.retrying.set(name, entry);
    }
    const queued = unitMembers.filter((name) => !subset.includes(name) && !partners.includes(name) && !isTerminal(ledger, name)
      && ledger.queue.some((waiting) => waiting.includes(name)));
    if (queued.length > 0) {
      ledger.queue.splice(0, ledger.queue.length, ...ledger.queue.map((waiting) => waiting.filter((name) => !queued.includes(name))).filter((waiting) => waiting.length > 0));
    }
    const group = uniqueSorted([...subset, ...partners, ...queued]);
    registerUnit(ledger, group);
    ledger.queue.push(group);
  } else if (unit) {
    holdUnsettled(ledger, subset, "lockfile-unrepairable", detail);
  } else {
    for (const half of splitIntoTwo(subset, ledger)) { queuePush(ledger, half); }
  }
  recordTrial(ledger, n, subset, "lockfile-unrepairable");
}

// The held names a repair could not revert under the subset's moves, which
// may be taken back to be tried with it (see settleRepairFailure).
function pinPartners (ledger, subset, edges) {
  const targets = uniqueSorted(edges.map((edge) => edge.split(" -> ").at(-1)));
  return targets.filter((name) => canTakeBack(ledger, subset, name));
}

function canTakeBack (ledger, subset, name) {
  return !subset.includes(name) && !ledger.pinRetried.has(name) && !ledger.stranded.has(name)
    && !ledger.culprits.some((entry) => entry.name === name) && !ledger.accepted.some((entry) => entry.name === name)
    && ledger.held_back.some((held) => held.name === name && PIN_PARTNER_REASONS.has(held.reason));
}

// `npm audit fix` exiting 1 means "unresolved vulnerabilities remain" - the
// expected, benign case. Any other status is a real failure (curation 403, a
// registry blip, corrupt state), and discarding it was not safe: the trial
// then validated a lockfile missing the audit remediations the PR head
// carries, so a green result "cleared" the subset against a state that was
// never the state under test, and the accepted lockfile silently dropped
// those security fixes.
//
// Two things have to agree before exit 1 is trusted, because either alone
// lets the same silent drop back in:
//   - npm can still produce an audit report. A real failure that happens to
//     exit 1 usually cannot.
//   - npm's own output does not report a failure. A curation 403 exits 1 and
//     leaves `npm audit --json` perfectly readable, so the report probe says
//     "benign" while a remediation was actually refused. The classifier names
//     that one, but an E404 is a plain install-error to it and slipped through
//     the same way - so any `npm error` line counts as well (PERF-4728).
//     Measured on npm 11: "vulnerabilities remain" prints its summary and no
//     `npm error` line; an unreachable registry, an unfetchable package and a
//     curation refusal all print one. dependency-update.mjs
//     (actions/update/classify.mjs) makes the same call, so the two halves of
//     the same action agree about what a failed audit fix means.
// npm's routine `npm warn ERESOLVE` is neither a fatal ERESOLVE to the
// classifier nor an error line, so it stays benign.
export function auditFixFailed (status, output, auditReportReadable) {
  if (status === 0) { return false; }
  if (status !== 1) { return true; }
  return classifyInstallFailure(output) !== "install-error" || /^npm error /m.test(output) || !auditReportReadable;
}

export function settleAuditFailure (ledger, n, subset, auditLog) {
  holdUnsettled(ledger, subset, "audit-fix-failed", logExcerpt(auditLog));
  recordTrial(ledger, n, subset, "audit-fix-failed");
}

// Rule 3's own discipline, replayed since a trial's audit fix can hit the
// identical failure mode: hold, never let a regression into the accepted
// lockfile silently. (The caller restores the tree.)
export function settleManifestViolation (ledger, n, subset, violation) {
  holdUnsettled(ledger, subset, "audit-fix-conflict", violation);
  recordTrial(ledger, n, subset, "manifest-violation");
}

// A name in this delta that is already convicted/held must not ride along in
// the trial (defect #6). Audit fix scans the whole tree regardless of the
// requested subset, so it can re-bump an already-terminal package on disk
// every trial; unless that entry is reverted in the lockfile itself, the trial
// validates against a lockfile that still carries it, and a failure gets
// wrongly blamed on whatever's left in the subset.
//
// The fix is to revert it in the lockfile, and there is deliberately no
// re-queue: the name is already terminal, so pruneSubset would drop it again.
// Each entry is put back as the accepted lockfile has it - or deleted outright
// when the accepted lockfile had none, never set to null, which is not a
// lockfile npm can read.
//
// Putting back the one entry is not enough on its own (PERF-4829). The trial
// installed the newer version, and npm rewrote the tree around it: the older
// version's dependencies that the newer one dropped are gone from the trial
// lockfile, and the newer one's additions are still in it. chromedriver 156
// replaced extract-zip with adm-zip, so restoring only chromedriver 122 left
// extract-zip and its tree missing, and the re-sync `npm ci` refused the
// lockfile ("Missing: extract-zip@2.0.1 ... from lock file") and aborted the
// whole bisect. So each reverted entry takes its nested subtree with it,
// pruneOrphans() drops what only the newer version needed, and repairEdges()
// puts the graph right until no edge in it is broken. What it cannot put right
// - a package the subset moved that needs a settled package the accepted
// lockfile cannot give it - comes back as a RepairError, for the caller to
// hold instead of validating a lockfile npm would refuse.
//
// A settled change is found by install, not by version alone: a git
// dependency that moved to another commit under the same version is a change
// lockDelta does not see, and left in place the trial validated against it.
// What the revert puts back that nothing reaches any more - a settled
// package's copy nested under one the subset moved, which no longer uses it -
// is dropped again rather than left for a pass to accept.
//
// Mutates `lock`. Returns the delta recomputed from the repaired lockfile,
// without the terminal names; whether anything was reverted (the caller must
// then re-install, or node_modules no longer matches the lockfile it is about
// to validate); the settled keys it reverted, and the keys the repair
// restored, pruned and reflagged, for the log.
export function revertTerminalEntries (ledger, lock, acceptedLock, delta) {
  const packages = lock.packages;
  const accepted = acceptedLock.packages ?? {};
  const settled = settledChanges(ledger, packages, accepted);
  if (settled.length === 0) { return { delta, reverted: false, settled: [], restored: [], pruned: [], reflagged: [] }; }
  // Entries are replaced, never edited in place, so a shallow copy keeps the
  // trial's lockfile as it was.
  const trial = { ...packages };
  // What the trial's versions of these packages pulled in, before they go.
  const pulledIn = reachable(packages, settled.filter((key) => Object.hasOwn(packages, key)));
  // Each key the repair wrote, and the accepted key it is a copy of.
  const written = new Map();
  for (const path of settled) {
    for (const key of replaceSubtree(packages, path, accepted, path)) { written.set(key, key); }
  }
  // Prune first: the newer version's hoisted dependencies are what occupy the
  // slots the older version's own copies go back into. Restoring first nested
  // a duplicate of each under the reverted package, and the delta filled with
  // moves nobody asked for - each one a name a failing trial could blame.
  const pruned = pruneOrphans(lock, acceptedLock, pulledIn, written);
  const restored = [];
  let unrepairable;
  // Pruning what the repair displaced, and dropping what it wrote that
  // nothing reaches, change the graph after the repair's last look - a copy
  // can lose the child it resolved through - so all three go again until a
  // look finds nothing to fix.
  for (let round = 1; ; round++) {
    const repair = repairEdges(lock, acceptedLock, written, trial, settled);
    restored.push(...repair.restored);
    // Once the repair has put back what is needed, what the newer versions
    // pulled in that still nothing reaches goes, even an entry the accepted
    // lockfile has identically: what kept it was the settled package's newer
    // version, and npm would not keep it without that.
    pruned.push(...pruneOrphans(lock, acceptedLock, new Set([...repair.displaced, ...pulledIn]), written, false));
    pruned.push(...dropUnused(packages, trial, written));
    const check = brokenEdges(lock, acceptedLock, correspondence(packages, accepted, written), written, trial, settled);
    unrepairable = check.unrepairable;
    if (check.fixes.length === 0) { break; }
    if (round === 10) { throw new RepairError(`the repair did not settle, still putting back ${check.fixes.slice(0, 5).map(([target]) => target).join(", ")}`); }
  }
  if (unrepairable.length > 0) {
    const shown = unrepairable.slice(0, 10).join(", ");
    const more = unrepairable.length > 10 ? `, and ${unrepairable.length - 10} more` : "";
    throw new RepairError(`reverting the settled packages leaves these dependencies with nothing accepted in range to resolve to: ${shown}${more}`, uniqueSorted(unrepairable));
  }
  // What came back carries the accepted lockfile's flags, and what stayed
  // carries the trial's; neither knows the repaired graph.
  const reflagged = recomputeFlags(lock, new Set(written.keys()));
  const repaired = lockDelta(acceptedLock, lock).filter((entry) => !isTerminal(ledger, entry.name));
  return { delta: repaired, reverted: true, settled, restored: uniqueSorted(restored), pruned: uniqueSorted(pruned), reflagged };
}

// Every node_modules key whose install the trial changed for an already-
// settled name: another version, another source under the same version, added
// or removed.
function settledChanges (ledger, packages, accepted) {
  return uniqueSorted([...Object.keys(packages), ...Object.keys(accepted)]).filter((key) => {
    if (!key.startsWith("node_modules/") || !isTerminal(ledger, key.split("node_modules/").at(-1))) { return false; }
    const before = isRealEntry(accepted[key]) ? accepted[key] : null;
    const after = isRealEntry(packages[key]) ? packages[key] : null;
    return (before !== null || after !== null) && !(before !== null && after !== null && sameInstall(before, after));
  });
}

// Drops what the repair wrote that nothing reaches, unless the trial had it
// exactly so - and, as pruneOrphans() does, whatever is nested under a
// dropped entry. Returns the keys it dropped.
function dropUnused (packages, trial, written) {
  const reached = reachable(packages, Object.keys(packages).filter(isPackageRoot));
  const unused = [...written.keys()].filter((key) => Object.hasOwn(packages, key) && !reached.has(key) && !sameInstall(trial[key], packages[key]));
  const dropped = uniqueSorted([...unused, ...unused.flatMap((key) => subtreeKeys(packages, key))]);
  for (const key of dropped) {
    delete packages[key];
    written.delete(key);
  }
  return dropped;
}

// --- lockfile repair (PERF-4829) --------------------------------------------

// Thrown when the repair cannot produce a lockfile npm would install; trial()
// holds the subset instead of validating. `edges` are the "<from> -> <name>"
// dependencies nothing could satisfy.
export class RepairError extends Error {
  constructor (message, edges = []) {
    super(message);
    this.edges = edges;
  }
}
// Node's resolution over lockfile keys, as npm reads a lockfile, with no
// network: the accepted lockfile already validated green, so "the version it
// resolved" is the version to restore, and a declared range - or, where it is
// not a semver range, the same install - is the test for "still satisfied".

function isObject (value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The root ("") and each workspace directory: keys with no node_modules/ in them.
function isPackageRoot (key) {
  return !/(^|\/)node_modules\//.test(key);
}

// The keys npm would look in, nearest first, when the package at `location`
// requires `name` - the way it reads a lockfile (arborist), which is what npm
// ci installs from: the package's own node_modules, then each enclosing
// package's, up to the root's. A workspace's enclosing package is the nearest
// workspace above it in `packages`, or the root; a plain directory in between
// (`tools/` in `tools/web`) is not a package, and npm never looks in its
// node_modules.
export function resolutionCandidates (location, name, packages = null) {
  const candidates = [];
  let at = location;
  for (;;) {
    candidates.push(at === "" ? `node_modules/${name}` : `${at}/node_modules/${name}`);
    if (at === "") { return candidates; }
    const cut = at.lastIndexOf("/node_modules/");
    at = cut >= 0 ? at.slice(0, cut) : (at.startsWith("node_modules/") ? "" : enclosingWorkspace(packages, at));
  }
}

function enclosingWorkspace (packages, dir) {
  if (packages === null) { return ""; }
  for (let cut = dir.lastIndexOf("/"); cut > 0; cut = dir.lastIndexOf("/", cut - 1)) {
    const parent = dir.slice(0, cut);
    if (Object.hasOwn(packages, parent) && isObject(packages[parent]) && !packages[parent].link) { return parent; }
  }
  return "";
}

export function resolveIn (packages, location, name) {
  return resolutionCandidates(location, name, packages).find((key) => Object.hasOwn(packages, key)) ?? null;
}

// --- semver ranges -----------------------------------------------------------
//
// Whether `version` satisfies `spec`, as npm's semver does it (not loose, no
// prereleases unless the range names one at the same version) - or null when
// `spec` is not a semver range at all: a git, file, link, url or workspace
// spec, a dist-tag, anything this does not parse. A caller treats null as
// "cannot tell" and falls back to the same install. Written out here because
// this script runs with nothing installed but npm itself; the tests check it
// against npm's own semver.

const SEMVER_NUMBER = "0|[1-9]\\d*";
const SEMVER_PART = "0|[1-9]\\d*|x|X|\\*";
const SEMVER_PRE_ID = "0|[1-9]\\d*|\\d*[a-zA-Z-][a-zA-Z0-9-]*";
const SEMVER_PRE = `(?:-((?:${SEMVER_PRE_ID})(?:\\.(?:${SEMVER_PRE_ID}))*))?`;
const SEMVER_BUILD = "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
const SEMVER_VERSION = new RegExp(`^v?(${SEMVER_NUMBER})\\.(${SEMVER_NUMBER})\\.(${SEMVER_NUMBER})${SEMVER_PRE}${SEMVER_BUILD}$`);
const SEMVER_PARTIAL = `[v=\\s]*(${SEMVER_PART})(?:\\.(${SEMVER_PART})(?:\\.(${SEMVER_PART})${SEMVER_PRE}${SEMVER_BUILD})?)?`;
const SEMVER_COMPARATOR = new RegExp(`^(?:(\\^)|(~>?)|((?:<|>)?=?))${SEMVER_PARTIAL}$`);
const SEMVER_HYPHEN = new RegExp(`^${SEMVER_PARTIAL}\\s+-\\s+${SEMVER_PARTIAL}$`);
const rangeCache = new Map();

function parseVersion (text) {
  const match = SEMVER_VERSION.exec(text);
  if (match === null) { return null; }
  const numbers = match.slice(1, 4).map(Number);
  if (numbers.some((n) => !Number.isSafeInteger(n))) { return null; }
  return { major: numbers[0], minor: numbers[1], patch: numbers[2], pre: match[4] === undefined ? [] : match[4].split(".") };
}

function comparePre (a, b) {
  if (a.length === 0 || b.length === 0) { return (a.length === 0 ? 1 : 0) - (b.length === 0 ? 1 : 0); }
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined || b[i] === undefined) { return a[i] === undefined ? -1 : 1; }
    const numeric = [/^\d+$/.test(a[i]), /^\d+$/.test(b[i])];
    if (numeric[0] && numeric[1]) {
      if (Number(a[i]) !== Number(b[i])) { return Number(a[i]) < Number(b[i]) ? -1 : 1; }
    } else if (numeric[0] !== numeric[1]) {
      return numeric[0] ? -1 : 1;
    } else if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
}

function compareVersions (a, b) {
  for (const part of ["major", "minor", "patch"]) {
    if (a[part] !== b[part]) { return a[part] < b[part] ? -1 : 1; }
  }
  return comparePre(a.pre, b.pre);
}

const isX = (part) => part === undefined || part === "x" || part === "X" || part === "*";
const semverAt = (major, minor, patch, pre = []) => ({ major, minor, patch, pre });
const NOTHING = [{ op: "<", version: semverAt(0, 0, 0, ["0"]) }];

// One comparator token, desugared into plain comparators: [] matches any
// release, NOTHING matches nothing, null is not a comparator.
function desugar (token) {
  const match = SEMVER_COMPARATOR.exec(token);
  if (match === null) { return null; }
  const [, caret, tilde, gtltRaw, M, m, p, preText] = match;
  const pre = preText === undefined ? [] : preText.split(".");
  if ([M, m, p].some((part) => !isX(part) && !Number.isSafeInteger(Number(part)))) { return null; }
  const [major, minor, patch] = [M, m, p].map((part) => (isX(part) ? 0 : Number(part)));
  if (caret !== undefined || tilde !== undefined) {
    if (isX(M)) { return []; }
    if (isX(m)) { return [{ op: ">=", version: semverAt(major, 0, 0) }, { op: "<", version: semverAt(major + 1, 0, 0, ["0"]) }]; }
    // ~1.2 and ^0.2 stay within the minor, ^1.2 within the major.
    const nextMinor = semverAt(major, minor + 1, 0, ["0"]);
    if (isX(p)) { return [{ op: ">=", version: semverAt(major, minor, 0) }, { op: "<", version: tilde !== undefined || major === 0 ? nextMinor : semverAt(major + 1, 0, 0, ["0"]) }]; }
    const upper = tilde !== undefined ? nextMinor
      : major !== 0 ? semverAt(major + 1, 0, 0, ["0"])
        : minor !== 0 ? nextMinor : semverAt(0, 0, patch + 1, ["0"]);
    return [{ op: ">=", version: semverAt(major, minor, patch, pre) }, { op: "<", version: upper }];
  }
  let gtlt = gtltRaw === "=" ? "" : gtltRaw;
  if (isX(M)) { return gtlt === ">" || gtlt === "<" ? NOTHING : []; }
  if (isX(m) || isX(p)) {
    if (gtlt === "") {
      return isX(m)
        ? [{ op: ">=", version: semverAt(major, 0, 0) }, { op: "<", version: semverAt(major + 1, 0, 0, ["0"]) }]
        : [{ op: ">=", version: semverAt(major, minor, 0) }, { op: "<", version: semverAt(major, minor + 1, 0, ["0"]) }];
    }
    let [M2, m2, p2] = [major, isX(m) ? 0 : minor, 0];
    if (gtlt === ">") {
      gtlt = ">=";
      if (isX(m)) { [M2, m2] = [M2 + 1, 0]; } else { m2 += 1; }
    } else if (gtlt === "<=") {
      gtlt = "<";
      if (isX(m)) { M2 += 1; } else { m2 += 1; }
    }
    return [{ op: gtlt, version: semverAt(M2, m2, p2, gtlt === "<" ? ["0"] : []) }];
  }
  return [{ op: gtlt === "" ? "=" : gtlt, version: semverAt(major, minor, patch, pre) }];
}

// `A - B`, inclusive, a partial bound filled the way npm fills it.
function desugarHyphen (match) {
  const [, fM, fm, fp, fpre, tM, tm, tp, tpre] = match;
  const parts = [fM, fm, fp, tM, tm, tp].filter((part) => !isX(part));
  if (parts.some((part) => !Number.isSafeInteger(Number(part)))) { return null; }
  const n = (part) => Number(part);
  const comparators = [];
  if (!isX(fM)) {
    comparators.push({ op: ">=", version: isX(fm) ? semverAt(n(fM), 0, 0) : isX(fp) ? semverAt(n(fM), n(fm), 0) : semverAt(n(fM), n(fm), n(fp), fpre === undefined ? [] : fpre.split(".")) });
  }
  if (!isX(tM)) {
    comparators.push(isX(tm) ? { op: "<", version: semverAt(n(tM) + 1, 0, 0, ["0"]) }
      : isX(tp) ? { op: "<", version: semverAt(n(tM), n(tm) + 1, 0, ["0"]) }
        : { op: "<=", version: semverAt(n(tM), n(tm), n(tp), tpre === undefined ? [] : tpre.split(".")) });
  }
  return comparators;
}

// A range as alternatives of comparator lists, or null when it is not one.
function parseRange (spec) {
  if (rangeCache.has(spec)) { return rangeCache.get(spec); }
  let range = null;
  if (typeof spec === "string" && !/[:/]/.test(spec)) {
    range = [];
    for (const alternative of spec.trim().split(/\s*\|\|\s*/)) {
      const hyphen = SEMVER_HYPHEN.exec(alternative.trim());
      if (hyphen !== null) {
        const comparators = desugarHyphen(hyphen);
        if (comparators === null) { range = null; break; }
        range.push(comparators);
        continue;
      }
      const tokens = alternative.trim()
        .replace(/([<>]=?|=)\s+/g, "$1")
        .replace(/~>?\s+/g, "~").replace(/\^\s+/g, "^")
        .split(/\s+/).filter((token) => token !== "");
      const comparators = [];
      for (const token of tokens) {
        const desugared = desugar(token);
        if (desugared === null) { comparators.length = 0; range = null; break; }
        comparators.push(...desugared);
      }
      if (range === null) { break; }
      range.push(comparators);
    }
  }
  rangeCache.set(spec, range);
  return range;
}

function meets (version, { op, version: bound }) {
  const order = compareVersions(version, bound);
  return op === "=" ? order === 0 : op === "<" ? order < 0 : op === "<=" ? order <= 0 : op === ">" ? order > 0 : order >= 0;
}

export function satisfies (version, spec) {
  const alias = typeof spec === "string" ? /^npm:(?:@[^/@]+\/)?[^@]+(?:@(.*))?$/.exec(spec) : null;
  const range = parseRange(alias === null ? spec : (alias[1] ?? "*"));
  const parsed = typeof version === "string" ? parseVersion(version) : null;
  if (range === null || parsed === null) { return null; }
  return range.some((comparators) => comparators.every((comparator) => meets(parsed, comparator))
    && (parsed.pre.length === 0 || comparators.some(({ version: bound }) => bound.pre.length > 0
      && bound.major === parsed.major && bound.minor === parsed.minor && bound.patch === parsed.patch)));
}

// Every edge npm installs for: dependencies, optional ones, and peers (npm 7+
// installs those too, and a lockfile records them). devDependencies only for
// the root and workspaces; a lockfile does not install them for anything else.
export function dependencyNames (key, entry) {
  if (!isObject(entry)) { return []; }
  const sections = ["dependencies", "optionalDependencies", "peerDependencies"];
  if (isPackageRoot(key)) { sections.push("devDependencies"); }
  return uniqueSorted(sections.flatMap((section) => (isObject(entry[section]) ? Object.keys(entry[section]) : [])));
}

// A peer, and only a peer: a name that is also a regular or optional
// dependency is installed for this package like any other.
function peerKind (entry, name) {
  if (!isObject(entry) || !isObject(entry.peerDependencies) || !Object.hasOwn(entry.peerDependencies, name)) { return null; }
  if ([entry.dependencies, entry.optionalDependencies].some((section) => isObject(section) && Object.hasOwn(section, name))) { return null; }
  return entry.peerDependenciesMeta?.[name]?.optional === true ? "optional" : "required";
}

// The same install: the same version from the same place. `resolved` too when
// both have one, or a git or tarball dependency that moved to another commit
// under the same package.json version would read as unchanged.
function sameInstall (a, b) {
  if (!isObject(a) || !isObject(b)) { return false; }
  if (a.link || b.link) { return a.link === b.link && a.resolved === b.resolved; }
  if (typeof a.resolved === "string" && typeof b.resolved === "string" && a.resolved !== b.resolved) { return false; }
  return a.version === b.version;
}

function subtreeKeys (packages, root) {
  const prefix = `${root}/node_modules/`;
  return Object.keys(packages).filter((key) => key === root || key.startsWith(prefix));
}

// Makes `to` and everything nested under it a copy of `from` and its subtree
// in `source` - or removes it, when `source` has no `from`. Returns the keys
// it wrote.
function replaceSubtree (packages, to, source, from) {
  for (const key of subtreeKeys(packages, to)) { delete packages[key]; }
  const written = [];
  for (const key of subtreeKeys(source, from)) {
    const target = to + key.slice(from.length);
    packages[target] = source[key];
    written.push(target);
  }
  return written;
}

// replaceSubtree() for the entry alone: `to` becomes a copy of `from` with
// nothing nested under it. Returns the key it wrote.
function replaceEntry (packages, to, source, from) {
  for (const key of subtreeKeys(packages, to)) { delete packages[key]; }
  packages[to] = source[from];
  return [to];
}

// Which accepted entry each trial entry stands for: the root and the
// workspaces for themselves, each key the repair wrote for the one it copied,
// any entry the accepted lockfile has identically at the same key, and - from
// those, edge by edge - whatever a dependency resolves to when it is the same
// install the accepted lockfile resolved there. A dependency the trial kept as
// accepted, a peer included, is reached this way wherever it now sits, and so
// is what it needs.
function correspondence (packages, accepted, written) {
  const origin = new Map(written);
  for (const key of Object.keys(packages)) {
    if (!origin.has(key) && Object.hasOwn(accepted, key) && (isPackageRoot(key) || sameInstall(packages[key], accepted[key]))) {
      origin.set(key, key);
    }
  }
  const work = [...origin.keys()];
  while (work.length > 0) {
    const at = work.pop();
    const from = origin.get(at);
    for (const name of dependencyNames(at, packages[at])) {
      const have = resolveIn(packages, at, name);
      if (have === null || origin.has(have)) { continue; }
      const want = resolveIn(accepted, from, name);
      if (want !== null && sameInstall(packages[have], accepted[want])) {
        origin.set(have, want);
        work.push(have);
      }
    }
  }
  return origin;
}

// Whether `at` or a package it is nested under is already a copy of the
// accepted entry at `want`. Nesting want's whole subtree there again would
// follow a cycle (a -> b -> a, at other versions) one level deeper on every
// pass, and never settle. That subtree is already visible from here through
// the copy above, so only the entry itself is nested; its dependencies
// resolve upward to that copy's, as they did in the accepted lockfile.
function copiedAlong (at, want, origin) {
  for (let key = at; key !== ""; key = key.includes("/node_modules/") ? key.slice(0, key.lastIndexOf("/node_modules/")) : "") {
    if (origin.get(key) === want) { return true; }
  }
  return false;
}

function nestedKey (at, name) {
  return `${at === "" ? "" : `${at}/`}node_modules/${name}`;
}

// The range `entry` declares for `name`, from the section npm takes the edge
// from (edgeKind's order), or null.
function declaredRange (key, entry, name) {
  const from = (section) => (isObject(entry[section]) && typeof entry[section][name] === "string" ? entry[section][name] : undefined);
  return (isPackageRoot(key) ? from("devDependencies") : undefined) ?? from("optionalDependencies") ?? from("dependencies") ?? from("peerDependencies") ?? null;
}

// Whether the install at `key` satisfies `range`: true, false, or null when
// that cannot be told (no install there, a link, a spec that is no range).
function fitsRange (packages, key, range) {
  return key === null || !isRealEntry(packages[key]) || range === null ? null : satisfies(packages[key].version, range);
}

// An accepted install of `name` to stand in where the one the revert put
// back will not do: in `range`, or - where that is no semver range - the same
// install as `like`. The one the accepted counterpart resolved when it
// serves, or else the first in key order.
const acceptedByName = new WeakMap();
function standIn (accepted, name, range, preferred, like = null) {
  const serves = (key) => fitsRange(accepted, key, range) ?? (like !== null && sameInstall(accepted[key], like));
  if (preferred !== null && serves(preferred)) { return preferred; }
  if (!acceptedByName.has(accepted)) {
    const index = new Map();
    for (const key of Object.keys(accepted).sort(byCodepoint)) {
      if (!key.includes("node_modules/") || !isRealEntry(accepted[key])) { continue; }
      const keyName = key.split("node_modules/").at(-1);
      index.set(keyName, [...(index.get(keyName) ?? []), key]);
    }
    acceptedByName.set(accepted, index);
  }
  return (acceptedByName.get(accepted).get(name) ?? []).find(serves) ?? null;
}

// Every broken edge out of what the root and the workspaces reach, as the
// fixes that put it right and what nothing can. An edge is broken when the
// repair left it newly missing or newly out of the range its package declares
// - newly against what the entry stands for: the accepted lockfile for an
// entry the repair wrote, the trial's for one it did not. Where the range is
// no semver range (git, file, a tag), being the same install as the accepted
// one stands in for "in range".
//
//   - A dependency that resolves to nothing gets the accepted copy of what
//     its accepted counterpart resolved: at that same key when it is one npm
//     would look in from here (it is free, or the edge would resolve),
//     otherwise nested under the package that needs it.
//   - A dependency of an entry the repair wrote keeps what it resolves to
//     when that is in range, whatever the subset moved it to: nesting the old
//     copy beside it is a duplicate npm would not make, and a key a failing
//     trial could blame. Out of range, the accepted copy is nested under it,
//     so whatever the trial resolved there for everyone else stays as it is.
//   - A dependency of an entry the repair did not write keeps what it
//     resolves to while that stays in range: the trial may have moved it on
//     purpose, and nesting the old one would undo that. Unless the repair
//     moved it: the trial resolved it to the accepted install at a key that
//     is gone now - pruned while nothing reached it, before the restore
//     reached it again - and that copy goes back there. Never at a key the
//     revert itself cleared (`settled`): that is a settled package's newer
//     copy, gone on purpose. When the revert put a settled package back out
//     of the range a package the subset moved needs, an accepted install in
//     range is nested under that package; with none, it cannot be put right.
//   - A copy the repair wrote is taken back out when what lies beyond it
//     serves everything that resolves to it: a child an accepted subtree
//     brought along to a place that already has one in range, or a settled
//     package's old copy the revert nested under a package the subset moved
//     that no longer wants it.
//   - A peer is shared with the package's parent, so a copy nested under the
//     package is one npm never resolves the peer edge through - a second
//     eslint or react beside the real one. A required peer is put back only
//     at the key the accepted lockfile had it, an optional one never, and a
//     peer that is present is never replaced. So a peer the repair left out
//     of range - a reverted plugin beside the eslint the subset moved, an
//     optional peer included, since npm holds one that is there to its
//     range - cannot be put right: validating it anyway would blame the peer
//     for the plugin's incompatibility.
//   - A missing dependency with no accepted counterpart and no accepted
//     install in range - from an entry that stands for none, like a package
//     the subset moved that needs a settled one the trial added - cannot be
//     put right. Neither can a required peer whose accepted key is not one
//     npm would look in. A missing optional dependency is left missing, as
//     npm does.
//   - Only an edge the repair broke counts: one the trial's own lockfile
//     left unresolved or out of range too - a peer under legacy-peer-deps, a
//     dependency of a `file:..` link target - is one npm already installs
//     that way, and has nothing to do with the revert. So is one the accepted
//     entry this one stands for declares and left unresolved itself: putting
//     the accepted graph back is what the revert is for, gap and all.
export function brokenEdges (lock, acceptedLock, origin, written, trial = lock.packages, settled = []) {
  const packages = lock.packages;
  const accepted = acceptedLock.packages ?? {};
  // target key -> [accepted key to copy there (null: take it out), whether its subtree comes too]
  const fixes = new Map();
  const unrepairable = [];
  const reached = [...reachable(packages, Object.keys(packages).filter(isPackageRoot))].sort(byCodepoint);
  // Who resolves to each key, so a copy is taken out only when everything
  // that resolves to it is served as well by what lies beyond it.
  const resolvedBy = new Map();
  for (const at of reached) {
    if (!isObject(packages[at]) || packages[at].link) { continue; }
    for (const name of dependencyNames(at, packages[at])) {
      const key = resolveIn(packages, at, name);
      if (key !== null) { resolvedBy.set(key, [...(resolvedBy.get(key) ?? []), [at, name]]); }
    }
  }
  // Whether the install at `key` would do for this edge: in the range it
  // declares, or the same install as what the entry stands for resolved - the
  // accepted lockfile for a key the repair wrote, the trial's for one it did
  // not. The second matters where the spec is no semver range (git, a tag),
  // and where npm resolved outside it on purpose (an override): what the
  // reference lockfile installed is what npm would install again.
  const serves = (at, name, key) => {
    const fits = fitsRange(packages, key, declaredRange(at, packages[at], name));
    if (fits === true) { return true; }
    const [refPackages, ref] = written.has(at)
      ? [accepted, origin.has(at) ? resolveIn(accepted, origin.get(at), name) : null]
      : [trial, Object.hasOwn(trial, at) ? resolveIn(trial, at, name) : null];
    return ref === null ? fits === null : sameInstall(packages[key], refPackages[ref]);
  };
  const servesAll = (key, replacement) => (resolvedBy.get(key) ?? []).every(([from, name]) => serves(from, name, replacement));
  for (const at of reached) {
    const entry = packages[at];
    if (!isObject(entry) || entry.link) { continue; }
    const from = origin.get(at);
    for (const name of dependencyNames(at, entry)) {
      const peer = peerKind(entry, name);
      const edge = `${at === "" ? "(root)" : at} -> ${name}`;
      const range = declaredRange(at, entry, name);
      const have = resolveIn(packages, at, name);
      const want = from === undefined ? null : resolveIn(accepted, from, name);
      if (peer === "optional") {
        // Never put back, but one that is there must be in range, as npm
        // holds it to: out of range where it was not, it cannot be put right.
        const [refPackages, ref] = written.has(at) ? [accepted, want] : [trial, Object.hasOwn(trial, at) ? resolveIn(trial, at, name) : null];
        if (fitsRange(packages, have, range) === false && (ref === null || fitsRange(refPackages, ref, range) !== false)) { unrepairable.push(edge); }
        continue;
      }
      const nearby = want !== null && resolutionCandidates(at, name, packages).includes(want);
      const before = Object.hasOwn(trial, at) ? resolveIn(trial, at, name) : null;
      if (have === null) {
        const stand = want ?? (peer === null ? standIn(accepted, name, range, null) : null);
        if (stand !== null && (nearby || peer === null)) {
          const target = nearby ? want : resolutionCandidates(at, name, packages).includes(stand) ? stand : nestedKey(at, name);
          fixes.set(target, [stand, !copiedAlong(at, stand, origin)]);
        } else if ((peer !== null || !(isObject(entry.optionalDependencies) && Object.hasOwn(entry.optionalDependencies, name)))
          && before !== null
          && !(want === null && from !== undefined && dependencyNames(from, accepted[from]).includes(name))) {
          unrepairable.push(edge);
        }
        continue;
      }
      const fits = fitsRange(packages, have, range);
      const candidates = resolutionCandidates(at, name, packages);
      const beyond = candidates.slice(candidates.indexOf(have) + 1).find((key) => Object.hasOwn(packages, key)) ?? null;
      // A copy the repair nested where what resolves from one level up would
      // serve as well - an accepted subtree's child, brought along to a place
      // that has it, or one in range of it - is a duplicate npm would not
      // make. Everything that resolves through it sees that same key next, so
      // when it serves them all, it goes.
      if (written.has(have) && beyond !== null && servesAll(have, beyond)) {
        fixes.set(have, [null, true]);
        continue;
      }
      if (written.has(at)) {
        if (want === null) { continue; }
        if (peer === null && !serves(at, name, have)) {
          fixes.set(nestedKey(at, name), [want, !copiedAlong(at, want, origin)]);
        } else if (peer !== null && fits === false && fitsRange(accepted, want, range) !== false) {
          unrepairable.push(edge);
        }
        continue;
      }
      if (peer === null && want !== null && !sameInstall(packages[have], accepted[want]) && !serves(at, name, have)
        && before !== null && !Object.hasOwn(packages, before) && sameInstall(trial[before], accepted[want])
        && !settled.some((path) => before === path || before.startsWith(`${path}/node_modules/`))) {
        fixes.set(before, [want, true]);
      } else if (fits === false && fitsRange(trial, before, range) === true
        // What the accepted lockfile resolved for this very edge - the same
        // range declared there, an override putting it out of that range on
        // purpose - is what validated green, and stays.
        && !(want !== null && sameInstall(packages[have], accepted[want]) && declaredRange(from, accepted[from], name) === range)) {
        const stand = peer === null ? standIn(accepted, name, range, want) : null;
        if (written.has(have) && beyond === before && sameInstall(packages[before], trial[before]) && servesAll(have, before)) {
          // What shadows the trial's install here is a settled package's old
          // copy the revert put back, nested under one the subset moved that
          // no longer wants it: take it out again rather than nest a third.
          fixes.set(have, [null, true]);
        } else if (stand === null) {
          unrepairable.push(edge);
        } else {
          fixes.set(nestedKey(at, name), [stand, !copiedAlong(at, stand, origin)]);
        }
      } else if (fits === null && peer === null && before !== null && isRealEntry(trial[before]) && isRealEntry(packages[have])
        && !sameInstall(packages[have], trial[before]) && fitsRange(trial, before, range) === null) {
        // A spec that is no range (git, a tag): what it resolved to in the
        // trial is all there is to go by. When the repair changed that, the
        // accepted copy of the same install goes under the package; with none,
        // it is left as it is, as it was before ranges were looked at.
        const stand = standIn(accepted, name, null, want, trial[before]);
        if (stand !== null) { fixes.set(nestedKey(at, name), [stand, !copiedAlong(at, stand, origin)]); }
      }
    }
  }
  // A fix that would write what is already there is no fix: the accepted
  // lockfile's own copy, out of range by an override, is as good as it gets.
  const real = [...fixes].filter(([target, [want]]) => want === null || packages[target] !== accepted[want]);
  return { fixes: real.map(([target, [want, subtree]]) => [target, want, subtree]), unrepairable: uniqueSorted(unrepairable) };
}

// Puts right every broken edge brokenEdges() can, then looks again, until a
// pass finds nothing left to fix: a copy put back has its own edges, and they
// are checked on the next pass like any other. Each fix writes or takes out
// at least one key, so the budget bounds a cycle that never settles; a sound
// accepted lockfile settles long before it.
//
// Mutates `lock` and `written`. Returns the keys it wrote, what the copies
// displaced (for one more prune), and the edges nothing could satisfy.
export function repairEdges (lock, acceptedLock, written, trial = lock.packages, settled = []) {
  const packages = lock.packages;
  const accepted = acceptedLock.packages ?? {};
  const restored = [];
  const displaced = new Set();
  let budget = 4 * Object.keys(accepted).length + 100;
  for (;;) {
    const { fixes, unrepairable } = brokenEdges(lock, acceptedLock, correspondence(packages, accepted, written), written, trial, settled);
    if (fixes.length === 0) { return { restored: uniqueSorted(restored), displaced, unrepairable }; }
    budget -= fixes.length;
    if (budget < 0) { throw new RepairError(`the repair did not settle, still putting back ${fixes.slice(0, 5).map(([target]) => target).join(", ")}`); }
    // Take-outs first: a write under a package one of them removes waits
    // for the next pass, which sees whether it is still needed.
    let changed = false;
    for (const [target, want, subtree] of fixes.toSorted(([, a], [, b]) => (a === null ? 0 : 1) - (b === null ? 0 : 1))) {
      const parent = target.includes("/node_modules/") ? target.slice(0, target.lastIndexOf("/node_modules/")) : null;
      if (want !== null && parent !== null && !Object.hasOwn(packages, parent)) { continue; }
      changed = true;
      if (Object.hasOwn(packages, target)) { for (const key of reachable(packages, [target])) { displaced.add(key); } }
      if (want === null) {
        for (const key of subtreeKeys(packages, target)) { delete packages[key]; written.delete(key); }
        continue;
      }
      const copied = subtree ? replaceSubtree(packages, target, accepted, want) : replaceEntry(packages, target, accepted, want);
      for (const key of copied) {
        written.set(key, want + key.slice(target.length));
        restored.push(key);
      }
    }
    if (!changed) { return { restored: uniqueSorted(restored), displaced, unrepairable }; }
  }
}

// --- dev / optional / devOptional / peer flags -------------------------------
//
// The revert and the restore copy entries in with the flags the accepted
// lockfile gave them, and leave every other entry with the trial's. Neither is
// right once the graph has changed: a package the trial left flagged dev that
// the reverted production package now needs stays dev, and a consumer's
// `npm ci --omit=dev` installs without it. So the flags are recomputed over
// the repaired graph the way npm computes them (arborist's calcDepFlags): an
// entry is not dev when some path from the root reaches it with no dev edge on
// it, not optional when one has no optional edge, not peer when one has no
// peer edge, and not devOptional when one has neither a dev nor an optional
// edge. An entry nothing reaches is left as it is.

const FLAGS = ["dev", "devOptional", "optional", "peer"];
const ENTRY_HEAD = new Set(["name", "version", "resolved", "integrity", "link"]);
const ENTRY_SECTIONS = new Set(["bin", "bundleDependencies", "bundledDependencies", "dependencies", "devDependencies", "engines", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "workspaces"]);

// The edge npm makes for `name` from `key`. A name listed in several sections
// gets the last of peer, prod, optional, dev - the order arborist loads them,
// each replacing the one before.
function edgeKind (key, entry, name) {
  const has = (section) => isObject(entry[section]) && Object.hasOwn(entry[section], name);
  if (isPackageRoot(key) && has("devDependencies")) { return { dev: true, optional: false, peer: false }; }
  if (has("optionalDependencies")) { return { dev: false, optional: true, peer: false }; }
  if (has("dependencies")) { return { dev: false, optional: false, peer: false }; }
  if (has("peerDependencies")) { return { dev: false, optional: entry.peerDependenciesMeta?.[name]?.optional === true, peer: true }; }
  return null;
}

// A workspace glob as a regular expression over lockfile keys. `*` is any
// run within one directory; a `**` segment is any number of whole
// directories, none included, so `packages/**/web` matches `packages/web`.
export function workspaceGlob (glob) {
  const parts = glob.replace(/^\.\//, "").replace(/\/+$/, "").split("/");
  const body = parts.map((part, index) => {
    const last = index === parts.length - 1;
    if (part === "**") { return last ? ".*" : "(?:[^/]+/)*"; }
    return part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*") + (last ? "" : "/");
  }).join("");
  return new RegExp(`^${body}$`);
}

// The root's workspaces, as the package-root keys their globs match.
function workspaceKeys (packages) {
  const globs = packages[""]?.workspaces;
  const patterns = Array.isArray(globs) ? globs : (isObject(globs) && Array.isArray(globs.packages) ? globs.packages : []);
  const matchers = patterns.filter((glob) => typeof glob === "string").map(workspaceGlob);
  return Object.keys(packages).filter((key) => key !== "" && isPackageRoot(key) && matchers.some((matcher) => matcher.test(key)));
}

// Each node's outgoing edges: [to, {dev, optional, peer}]. A link leads to its
// target with a plain edge; a target outside the project (`..`) installs
// nothing of its own here, so it leads nowhere.
function flagEdges (packages, key) {
  const entry = packages[key];
  if (!isObject(entry)) { return []; }
  if (entry.link) {
    return typeof entry.resolved === "string" && Object.hasOwn(packages, entry.resolved)
      ? [[entry.resolved, { dev: false, optional: false, peer: false }]] : [];
  }
  if (key === ".." || key.startsWith("../")) { return []; }
  const edges = [];
  for (const name of dependencyNames(key, entry)) {
    const kind = edgeKind(key, entry, name);
    const to = kind === null ? null : resolveIn(packages, key, name);
    if (to !== null) { edges.push([to, kind]); }
  }
  return edges;
}

// Every key reachable from `starts` along the edges `passes` lets through.
function flagReach (packages, starts, passes) {
  const reached = new Set();
  const work = [...starts];
  while (work.length > 0) {
    const key = work.pop();
    if (reached.has(key)) { continue; }
    reached.add(key);
    for (const [to, kind] of flagEdges(packages, key)) {
      if (!reached.has(to) && passes(kind)) { work.push(to); }
    }
  }
  return reached;
}

// The entry with `flags` in place of whatever flags it had, each placed where
// npm writes it: in the alphabetical run after version/resolved/integrity,
// before dependencies, engines and the other sections.
function withFlags (entry, flags) {
  const keys = Object.keys(entry).filter((key) => !FLAGS.includes(key));
  const pending = FLAGS.filter((flag) => flags[flag]);
  const result = {};
  for (const key of keys) {
    while (pending.length > 0 && !ENTRY_HEAD.has(key) && (ENTRY_SECTIONS.has(key) || byCodepoint(pending[0], key) < 0)) {
      result[pending.shift()] = true;
    }
    result[key] = entry[key];
  }
  for (const flag of pending) { result[flag] = true; }
  return result;
}

// What npm skips an entry with these flags for, under one --omit choice.
function omittedBy (flags, omit) {
  return Boolean((flags.dev && omit.dev) || (flags.optional && omit.optional)
    || (flags.devOptional && omit.dev && omit.optional) || (flags.peer && omit.peer));
}

// The flags that skip an entry only where both `a` and `b` would. Each flag
// stands for one --omit condition, so a condition goes in when both skip the
// entry under it; whatever cannot be said with a flag (skipped for dev in one,
// for peer in the other) is left out, and the entry installed.
function meetFlags (a, b) {
  const both = (omit) => omittedBy(a, omit) && omittedBy(b, omit);
  const dev = both({ dev: true });
  const optional = both({ optional: true });
  return { dev, optional, devOptional: !dev && !optional && both({ dev: true, optional: true }), peer: both({ peer: true }) };
}

// An entry in `written` - one the repair copied in from the accepted
// lockfile - gets exactly the flags the repaired graph gives it. Any other
// entry gets the flags that skip it only where both its current flags and the
// recomputed ones would: the reviewer's case, a shared dependency left flagged
// dev that a production package now needs, is cleared, but an entry npm itself
// left with a stale flag is not rewritten to one that installs less. A change
// that skips an entry in one place and installs it in another (devOptional to
// peer) keeps only what both agree on, so neither one's omission wins. A wrong
// guess here costs an unneeded install, never a missing one. An extraneous
// entry is left alone, as npm writes no flags for one. With no `written`,
// every entry is set exactly.
//
// Mutates `lock`: an entry whose flags change is replaced with a copy, never
// edited in place, since the revert shares entry objects with the accepted
// lockfile. Returns the keys whose flags it changed.
export function recomputeFlags (lock, written = null) {
  const packages = lock.packages;
  if (!isObject(packages) || !Object.hasOwn(packages, "")) { return []; }
  const starts = ["", ...workspaceKeys(packages)];
  const reached = flagReach(packages, starts, () => true);
  const notDev = flagReach(packages, starts, (kind) => !kind.dev);
  const notOptional = flagReach(packages, starts, (kind) => !kind.optional);
  const notDevOptional = flagReach(packages, starts, (kind) => !kind.dev && !kind.optional);
  const notPeer = flagReach(packages, starts, (kind) => !kind.peer);
  const changed = [];
  for (const key of Object.keys(packages)) {
    const entry = packages[key];
    if (key === "" || !reached.has(key) || !isObject(entry) || entry.link || entry.extraneous || starts.includes(key)) { continue; }
    const dev = !notDev.has(key);
    const optional = !notOptional.has(key);
    const flags = { dev, optional, devOptional: !notDevOptional.has(key) && !dev && !optional, peer: !notPeer.has(key) };
    const current = Object.fromEntries(FLAGS.map((flag) => [flag, entry[flag] === true]));
    const next = written === null || written.has(key) ? flags : meetFlags(current, flags);
    if (FLAGS.every((flag) => current[flag] === next[flag])) { continue; }
    packages[key] = withFlags(entry, next);
    changed.push(key);
  }
  return changed.sort(byCodepoint);
}

// Every key reachable from `starts` by following dependencies (and workspace
// links), the starts included. `follows(from, name, to)` can refuse an edge.
export function reachable (packages, starts, follows = () => true) {
  const reached = new Set();
  const work = [...starts];
  while (work.length > 0) {
    const key = work.pop();
    if (reached.has(key) || !Object.hasOwn(packages, key)) { continue; }
    reached.add(key);
    const entry = packages[key];
    if (isObject(entry) && entry.link && typeof entry.resolved === "string") { work.push(entry.resolved); }
    for (const name of dependencyNames(key, entry)) {
      const resolved = resolveIn(packages, key, name);
      if (resolved !== null && follows(key, name, resolved)) { work.push(resolved); }
    }
  }
  return reached;
}

// Removes what only the trial's versions of the reverted packages depended
// on (chromedriver 156's adm-zip): a key among `candidates` - reachable from
// those packages before the revert - that the root and the workspaces no
// longer reach. Left in, it stays in the trial's delta and gets accepted on a
// pass, though nothing needs it. Nothing outside `candidates` is touched, and
// neither is an entry the accepted lockfile has identically: that state
// validated green, so whatever it holds is not this trial's to change.
//
// An edge out of a `reverted` entry counts only when it lands in the range
// the package declares, or on the install the accepted lockfile resolved for
// it (a spec that is no range, an override). Otherwise chromedriver 122's
// proxy-agent ^6 edge, still resolving to the proxy-agent 8 that 156 hoisted,
// kept that whole tree alive, and its own 6.x copy could only go back nested.
// A peer edge always counts: the restore never replaces a peer that is
// present, so pruning one here would leave the package with none.
// `reverted` maps each key the repair wrote to the accepted key it copies.
//
// Mutates `lock`. Returns the keys it removed.
export function pruneOrphans (lock, acceptedLock, candidates, reverted = new Map(), keepAccepted = true) {
  const packages = lock.packages;
  const accepted = acceptedLock.packages ?? {};
  const follows = (from, name, to) => {
    if (!reverted.has(from) || peerKind(packages[from], name) !== null) { return true; }
    // As brokenEdges() judges it: in the range the reverted package declares,
    // or the install the accepted one had (a spec that is no range, an
    // override), resolved from the accepted key it is a copy of, wherever it
    // now sits.
    if (fitsRange(packages, to, declaredRange(from, packages[from], name)) === true) { return true; }
    const want = resolveIn(accepted, reverted.get(from), name);
    return want !== null && sameInstall(packages[to], accepted[want]);
  };
  const reached = reachable(packages, Object.keys(packages).filter(isPackageRoot), follows);
  const pruned = [...candidates].filter((key) => Object.hasOwn(packages, key) && !reached.has(key)
    && !isPackageRoot(key) && !packages[key]?.inBundle && !(keepAccepted && sameInstall(packages[key], accepted[key])));
  // What is nested under a pruned entry goes with it, even an entry the
  // accepted lockfile has identically: only its own directory resolves to it,
  // and left behind it is a copy under a package that is not there.
  const subtrees = pruned.flatMap((key) => subtreeKeys(packages, key));
  const removed = uniqueSorted([...pruned, ...subtrees]);
  for (const key of removed) { delete packages[key]; }
  return removed;
}

// Green: everything the trial moved is accepted. Requested names the delta
// cannot account for are held as not-reproducible: "npm update <name>" cannot
// reproduce every change a lockfile can carry (a nested transitive that only
// audit fix bumps, or an entry the PR *removed*), so nothing else would ever
// make them terminal, and left unmarked they drain the queue and trip I3 -
// which aborts the whole run and discards every correct attribution with them.
export function settlePass (ledger, n, subset, delta) {
  ledger.accepted.push(...delta);
  holdUnsettled(ledger, subset, "not-reproducible", NOT_REPRODUCIBLE_ON_PASS);
  recordTrial(ledger, n, subset, "pass", delta);
}

// A first timeout requeues the same subset once; a second holds it.
export function settleTimeout (ledger, n, subset) {
  const key = subset.join(",");
  if (!ledger.timedOutOnce.has(key)) {
    ledger.timedOutOnce.add(key);
    queuePush(ledger, subset);
  } else {
    holdUnsettled(ledger, subset, "validate-timeout", "validate timed out twice on this subset");
  }
  recordTrial(ledger, n, subset, "timeout");
}

// Red: the failure belongs to the trial's whole delta (I2), not the requested
// subset. One name in it is convicted; more are split and requeued. Requested
// names the delta cannot account for - trial {A,B}, only A reproducible - are
// held as not-reproducible for the same reason as on a pass.
//
// An EMPTY delta convicts nothing. The trial installed exactly a state
// that already validated green, so the failure cannot be attributed to the
// subset - most likely a flaky validate - and convicting it would roll back
// and file issues for packages that did nothing. If the accepted set really is
// broken, finalize's re-validation says so.
//
// A trial of one name can still have a wider delta: every trial runs
// whole-tree `npm audit fix`, which can move others along with it (PERF-4728).
// Splitting that delta requeued the same name with the same co-movers, so it
// failed the same way until the budget ran out and everything was held with no
// culprit named. Instead, the co-movers it has not been tried against go
// first, each alone, and the name goes after them: a co-mover that passes is
// accepted and one that fails is convicted, and either way it leaves this
// name's next delta. A name that still fails with nothing but co-movers it
// was already tried against cannot be tried alone yet, so it is held back as
// `not-isolatable` - convicted of nothing, since which of them is at fault
// cannot be told from here, and guessing blamed healthy packages. Held, it is
// terminal, so its moves are reverted out of the co-movers' trials and they
// are settled on their own. Then, once the queue is empty, retryNotIsolatable
// tries it once more: its co-movers are settled by then and reverted out of
// its delta, so that trial is effectively it alone. Only a name that still
// cannot be tried alone stays held, for a human. `failedWithCoMovers` is never
// cleared, not even when a pass moves the baseline: a stale entry can only
// hold a name early, and that end-of-run retry is what replaced the clearing.
//
// A culprit's record is culpritEntry's: its top-level copy, from the trial's
// delta - or the changed set when the delta does not have it - plus `copies`.
export function settleFail (ledger, n, subset, delta, validateLog) {
  const blamed = deltaNames(delta);
  if (blamed.length === 0) {
    holdUnsettled(ledger, subset, "not-reproducible", NOT_REPRODUCIBLE_NO_DELTA);
    recordTrial(ledger, n, subset, "fail-no-delta", []);
    return;
  }
  holdUnsettled(ledger, subset.filter((name) => !blamed.includes(name)), "not-reproducible", NOT_REPRODUCIBLE_ON_FAIL);
  const group = ledger.pinGroups.has(subset.join(",")) ? subset.filter((name) => blamed.includes(name)) : [];
  if (group.length > 1) {
    settlePinGroupFail(ledger, subset, group, blamed.filter((name) => !subset.includes(name)), delta);
  } else if (subset.length === 1 && blamed.length > 1 && blamed.includes(subset[0])) {
    const name = subset[0];
    const coMovers = blamed.filter((other) => other !== name);
    const tried = ledger.failedWithCoMovers.get(name) ?? new Set();
    const untried = coMovers.filter((other) => !tried.has(other));
    if (untried.length > 0 && !ledger.isolationRetried.has(name)) {
      for (const other of untried) { tried.add(other); }
      ledger.failedWithCoMovers.set(name, tried);
      for (const other of untried) { queueUnit(ledger, other); }
      queueUnit(ledger, name);
    } else {
      // From the trial's delta: a name queued alone can be a transitive the
      // changed set never listed.
      ledger.held_back.push({
        ...changedEntry(delta, name), reason: "not-isolatable",
        detail: `every trial of it also moved ${coMovers.join(", ")} (npm audit fix), so it could not be tried alone; one of them breaks validation`
      });
    }
  } else if (blamed.length === 1) {
    const source = delta.some((entry) => entry.name === blamed[0]) ? delta : ledger.changed;
    ledger.culprits.push(culpritEntry(source, blamed[0], n, logExcerpt(validateLog)));
  } else if (ledger.failedDeltas.has(blamed.join(","))) {
    // The same delta failed before, from another subset: splitting it again
    // would only requeue it (audit fix moves all of it whichever half is
    // asked for). The requested names go one at a time instead, which the
    // single-name rule above settles.
    for (const name of subset.filter((requested) => blamed.includes(requested))) { queueUnit(ledger, name); }
  } else {
    ledger.failedDeltas.add(blamed.join(","));
    for (const half of splitIntoTwo(blamed, ledger)) { queuePush(ledger, half); }
  }
  recordTrial(ledger, n, subset, "fail", delta);
}

// A pin group (settleRepairFailure) failed. It is one unit, as a single name
// is: splitting it only reruns the trials that formed it, and settling one
// member alone would revert the other out from under its pin. So the
// single-name rule applies to the group as a whole - its co-movers it has not
// been tried against go first, each alone, and the group after them - and a
// group that still fails is held whole as `not-isolatable`, never one member
// convicted or accepted without the others. Its members are marked retried,
// for both retries: retryNotIsolatable trying one alone, or another group
// taking one back, would only hit the same pin and trade this hold's reason
// for a less useful one.
function settlePinGroupFail (ledger, subset, group, coMovers, delta) {
  const key = subset.join(",");
  const tried = ledger.failedWithCoMovers.get(key) ?? new Set();
  const untried = coMovers.filter((other) => !tried.has(other));
  if (untried.length > 0) {
    for (const other of untried) { tried.add(other); }
    ledger.failedWithCoMovers.set(key, tried);
    for (const other of untried) { queueUnit(ledger, other); }
    ledger.queue.push(subset);
    return;
  }
  const along = coMovers.length > 0 ? `, and every trial of them also moved ${coMovers.join(", ")} (npm audit fix)` : "";
  for (const name of group) {
    ledger.isolationRetried.add(name);
    ledger.pinRetried.add(name);
    // A partner taken back from a not-isolatable hold keeps that hold's
    // co-movers in the report: they are usually settled and reverted out of
    // this delta by now, so `along` no longer names them.
    const prior = ledger.retrying.get(name);
    const before = prior?.reason === "not-isolatable" ? `; before that, ${prior.detail}` : "";
    ledger.held_back.push({
      ...changedEntry(delta, name), reason: "not-isolatable",
      detail: `coupling group: ${group.join(", ")} - npm moves these only together (one pins another exactly, or needs its new version through a range the other's baseline falls outside), so they could only be tried together${along}; one of them breaks validation${before}`
    });
  }
}

// Once the queue is empty: the first `not-isolatable` hold not yet retried is
// taken back and queued alone (see settleFail). Its co-movers are all terminal
// now - the other holds included, which is why it is one at a time: taking two
// back together would put each back in the other's delta - so the trial
// reverts them out of its delta. A retried name that still fails with
// co-movers is held for good. Returns whether anything was queued, so the
// caller knows to run the queue again.
export function retryNotIsolatable (ledger) {
  const entry = ledger.held_back.find((held) => held.reason === "not-isolatable" && !ledger.isolationRetried.has(held.name));
  if (entry === undefined) { return false; }
  ledger.isolationRetried.add(entry.name);
  ledger.held_back.splice(ledger.held_back.indexOf(entry), 1);
  ledger.retrying.set(entry.name, entry);
  ledger.queue.push([entry.name]);
  return true;
}

// A culprit's record: its top-level copy (see changedEntry), and in `copies`
// every copy of it in `entries` - the repair agent has to see all of them land.
export function culpritEntry (entries, name, trial, excerpt) {
  return {
    ...changedEntry(entries, name),
    copies: entries.filter((entry) => entry.name === name).map(({ path, from, to }) => ({ path, from, to })),
    reason: "validate-failed", trial, log_excerpt: excerpt
  };
}

// Budget ran out: everything still queued is held, unsettled names only.
// A not-isolatable hold taken back for its retry (retryNotIsolatable) that
// never got to run goes back as it was: its co-movers are what a human needs,
// and `budget-exhausted` would lose them.
export function holdQueued (ledger) {
  for (const subset of ledger.queue) {
    for (const name of subset) {
      if (ledger.retrying.has(name) && !isTerminal(ledger, name)) { ledger.held_back.push(ledger.retrying.get(name)); }
    }
    holdUnsettled(ledger, subset, "budget-exhausted", "ran out of budget before this could be tried");
  }
}

// I2/defect #4: the accepted set's own final state failed - hold the whole
// thing back rather than silently shipping a broken lockfile or dropping the
// report of why. One record per accepted entry, as the bash wrote them.
export function holdAcceptedAtFinalize (ledger) {
  for (const entry of ledger.accepted) {
    hold(ledger, entry.name, "validate-failed-at-finalize", "the accepted set failed on final re-validation");
  }
  ledger.accepted = [];
}

// I3: names in the original changed set that never reached a bucket.
export function unaccountedNames (ledger, allNames) {
  return allNames.filter((name) => !isTerminal(ledger, name));
}

export function buildReport ({ outcome, ledger, finalValidated, finalLog, budgetSeconds, usedSeconds, trialsRun, baseRef, baseSha, baselineCleared }) {
  return {
    schema: 1,
    outcome,
    baseline: { ref: baseRef, sha: baseSha, cleared: baselineCleared },
    accepted: ledger.accepted,
    culprits: ledger.culprits,
    held_back: ledger.held_back,
    trials: ledger.trials,
    final: { validated: finalValidated, log_excerpt: logExcerpt(finalLog) },
    budget: {
      limit_seconds: budgetSeconds,
      used_seconds: usedSeconds,
      exhausted: outcome === "budget-exhausted",
      trials_run: trialsRun,
      queue_remaining: ledger.queue
    },
    granularity_note: "culprits/held-backs are held at the name level; every copy of that name across workspaces stays at baseline"
  };
}

// Returns the options, or a message saying why the arguments are unusable.
// A flag given last with no value reads as empty, which then fails the
// required-option check. (The bash's `shift 2` never shifted there and looped.)
export function parseArgs (argv) {
  const options = { validate: "", report: "", base: "HEAD", budgetSeconds: "3600", validateTimeout: "" };
  const flags = { "--validate": "validate", "--report": "report", "--base": "base", "--budget-seconds": "budgetSeconds", "--validate-timeout": "validateTimeout" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = flags[argv[i]];
    if (key === undefined) { return { error: `unknown argument: ${argv[i]}` }; }
    options[key] = argv[i + 1] ?? "";
  }
  if (options.validate === "") { return { error: "--validate is required" }; }
  if (options.report === "") { return { error: "--report is required" }; }
  if (options.base === "") { return { error: "--base needs a git ref" }; }
  // Whole seconds only. The bash fed these to $(( )) and jq --argjson, where a
  // non-number silently became 0 or broke the report; here it is refused up front.
  if (!/^\d+$/.test(options.budgetSeconds)) { return { error: "--budget-seconds needs a whole number of seconds" }; }
  if (options.validateTimeout !== "" && !/^\d+$/.test(options.validateTimeout)) { return { error: "--validate-timeout needs a whole number of seconds" }; }
  const budgetSeconds = Number(options.budgetSeconds);
  const validateTimeout = options.validateTimeout === "" ? Math.max(Math.floor(budgetSeconds / 4), 300) : Number(options.validateTimeout);
  return { validate: options.validate, report: options.report, base: options.base, budgetSeconds, validateTimeout };
}

// ---------------------------------------------------------------------------
// I/O: processes, files, the clock.

// Mockable clock: DEP_BISECT_FAKE_CLOCK_FILE lets the test harness advance
// time without sleeping.
function nowSeconds () {
  const fake = process.env.DEP_BISECT_FAKE_CLOCK_FILE;
  if (fake && existsSync(fake)) { return Number.parseInt(readFileSync(fake, "utf8").trim(), 10) || 0; }
  return Math.floor(Date.now() / 1000);
}

function commandExists (name) {
  return (process.env.PATH ?? "").split(path.delimiter).some((dir) => {
    if (dir === "") { return false; }
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function exitStatus (result) {
  if (result.error) { return 127; }
  if (result.signal) { return 128 + (os.constants.signals[result.signal] ?? 0); }
  return result.status ?? 1;
}

// Runs a command with stdout and stderr merged in the order it wrote them -
// what `out=$(cmd 2>&1)` captured - by handing both the same file. Nothing is
// buffered in a pipe, so a large npm log cannot hit a maxBuffer.
function runMerged (ctx, file, args) {
  const capture = path.join(ctx.workDir, "command.out");
  const fd = openSync(capture, "w");
  let result;
  try {
    result = spawnSync(file, args, { stdio: ["inherit", fd, fd] });
  } finally {
    closeSync(fd);
  }
  return { status: exitStatus(result), output: trimTrailingNewlines(readFileSync(capture, "utf8")) };
}

// stdout only; stderr is passed through, or discarded with quietStderr.
function runStdout (file, args, { quietStderr = false } = {}) {
  const result = spawnSync(file, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["inherit", "pipe", quietStderr ? "ignore" : "inherit"] });
  return { status: exitStatus(result), stdout: result.stdout ?? "" };
}

function readLock () { return readFileSync(LOCKFILE); }

function parseLock (bytes, what) {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    return die(`::error::dep-bisect: ${what} is not valid JSON: ${error.message}`);
  }
}

// Every tracked file back to HEAD. Errors are ignored, as `|| true` did.
function gitCheckoutAll () {
  spawnSync("git", ["checkout", "--", "."], { stdio: ["inherit", "inherit", "ignore"] });
}

// Covers every workspace automatically (git status scans the whole working
// tree), unlike a root-only `git diff -- package.json` check would.
//
// `-uall` so git never collapses an untracked directory into a single entry
// (`?? .github/`), which it does when the directory holds no tracked files.
// The assert then names the actual file, and a path-based judgement about it
// is possible at all.
//
// The workflow's own staged wrappers are NOT filtered out here, and must not
// be: it writes `.github/aw/dep-*` to `.git/info/exclude` before invoking
// this script, so they are already invisible to `git status`. A
// directory-wide filter would additionally hide a genuinely unexpected file
// such as `.github/aw/rogue`, weakening the assert for a case the workflow
// already handles.
//
// `core.fileMode=false` so a mode-only change does not read as dirty. gh-aw
// restores .github from the activation job's artifact, artifacts do not keep
// file modes, and every tracked 755 script arrives 644: with modes compared,
// that aborted active-monitoring's 2026-11 bisect at startup
// (FamilySearch/active-monitoring#105) although no file's
// content had changed. A mode cannot change what npm resolves, so it is not
// the kind of change this assert guards against.
function assertOnlyLockfileDirty (ctx) {
  const { stdout } = runStdout("git", ["-c", "core.fileMode=false", "status", "--porcelain", "-uall", "--ignore-submodules", "--", "."]);
  const dirty = dirtyPathsFromPorcelain(stdout, ctx.gitPrefix);
  if (dirty.length === 0) { return true; }
  log("::error::dep-bisect: unexpected changes outside package-lock.json:");
  log(dirty.join("\n"));
  return false;
}

function rangeViolations () {
  return rangeViolationsFromLs(runStdout("npm", ["ls", "--json", "--depth=1", "--long=false"], { quietStderr: true }).stdout);
}

// I5. Returns "" when clean, else what was violated.
//
// Workspaces: assertOnlyLockfileDirty covers every workspace's package.json,
// and rangeViolations reads each workspace's own direct dependencies.
function manifestAndRangeViolation (ctx) {
  if (!assertOnlyLockfileDirty(ctx)) { return "package.json changed outside declared updates"; }
  const current = rangeViolations();
  if (current === null) {
    return "direct dependency resolved outside its declared range: could not read 'npm ls --json' output to verify declared ranges";
  }
  const fresh = newRangeViolations(current, ctx.baselineRangeViolations);
  return fresh.length > 0 ? `direct dependency resolved outside its declared range: ${fresh.join(", ")}` : "";
}

// I1: every trial starts from a state byte-identical to a previously
// validated-green one - the whole tree, not just the lockfile. A prior trial's
// npm update/audit fix can leave a workspace package.json dirty (rule 1 says
// that never happens, but this is the enforcement, not the trust); the
// checkout resets every tracked file to HEAD before the snapshot is overlaid,
// so a stray write never survives into the next trial.
function restoreFrom (ctx, snapshot) {
  gitCheckoutAll();
  writeFileSync(LOCKFILE, snapshot);
  const { status, output } = runMerged(ctx, "npm", ["ci", "--ignore-scripts"]);
  if (status === 0) { return; }
  // Distinguish the one cause a human can act on immediately. The baseline is
  // the PR's BASE branch lockfile, so when curation starts blocking a version
  // that is committed there - and clearBlockedBaseline could not move past it -
  // this install 403s, and "restoring from a known-good snapshot" would send
  // the reader looking for a corrupt snapshot instead.
  die(isCurationBlock(output)
    ? `::error::dep-bisect: the baseline lockfile (${ctx.baseRef}) is itself blocked by Artifactory curation, so no trial can be installed and nothing can be attributed. Merge the pull request that unblocks the base, then rerun.`
    : "::error::dep-bisect: npm ci failed while restoring from a known-good snapshot", output);
}

// A base lockfile that curation now refuses (PERF-4615). The baseline is the
// PR's base branch, and when a CVE lands on a version committed there, `npm
// ci` on it 403s - so restoreFrom used to stop with "merge the PR that
// unblocks the base", which is the very PR this agent was dispatched to repair
// (actions/update/install.sh had already moved past the block on the head).
// The agent could never run exactly when the base needed it most.
//
// So clear it the way install.sh clears the head, with no judgment: name the
// refused packages from npm's own output, `npm update` them within their
// governing ranges, `npm ci` again, bounded. The moved names are then part of
// the baseline, not candidates: their old versions cannot be installed at all,
// so they can never be held back or blamed - and when the head carries the
// same unblock (it normally does), they drop out of the delta entirely. The
// cleared baseline is validated like any other; if the unblock itself breaks
// validation, that is `baseline-red`, a human's problem, as before.
//
// Only curation's own wording is acted on (an expired token also 403s), and
// anything it cannot clear falls through to restoreFrom's error unchanged.
// Sets ctx.baselineCleared ([{path,name,from,to}]), and ctx.baselineInstalled
// when node_modules was left installed from ctx.headLock, so the baseline
// step need not install the same bytes a second time.
function clearBlockedBaseline (ctx) {
  gitCheckoutAll();
  const before = ctx.headLock;
  writeFileSync(LOCKFILE, before);
  let pass = 0;
  const giveUp = () => { writeFileSync(LOCKFILE, before); };
  for (;;) {
    const ci = runMerged(ctx, "npm", ["ci", "--ignore-scripts"]);
    if (ci.status === 0) { break; }
    if (!isCurationBlock(ci.output)) { return; }
    pass += 1;
    if (pass > 5) {
      log("::warning::dep-bisect: the baseline is still blocked by curation after 5 update passes");
      return giveUp();
    }
    const names = curationBlockedNames(ci.output);
    if (names.length === 0) { return giveUp(); }
    log(`dep-bisect: the baseline (${ctx.baseRef}) is blocked by curation (pass ${pass}): ${names.join(" ")} - moving them within range, as actions/update did on the head`);
    const passStart = readLock();
    const update = runMerged(ctx, "npm", ["update", "--ignore-scripts", ...names]);
    if (update.status !== 0 && !lines(update.output).some((line) => /blocked by.*curation/.test(line))) {
      log(update.output);
      return giveUp();
    }
    // This pass's update moved nothing (on any pass, not just the first):
    // another npm ci would be refused the same way, so stop here.
    if (readLock().equals(passStart)) { return giveUp(); }
  }
  ctx.baselineInstalled = true;   // only a successful npm ci leaves the loop
  if (pass === 0) { return; }     // it installed as committed: nothing to clear
  // Reset any manifest npm update might have touched, but keep the cleared
  // lockfile - the checkout alone would put HEAD's back.
  const cleared = readLock();
  gitCheckoutAll();
  writeFileSync(LOCKFILE, cleared);
  ctx.baselineCleared = lockDelta(parseLock(before, "the baseline lockfile"), parseLock(cleared, "the cleared baseline lockfile"));
  if (ctx.baselineCleared.length > 0) {
    ctx.headLock = cleared;
    const moves = uniqueSorted(ctx.baselineCleared.map((m) => `${m.name} ${m.from ?? "-"} -> ${m.to ?? "removed"}`));
    log(`::warning::dep-bisect: the baseline (${ctx.baseRef}) was blocked by curation; cleared by moving ${moves.join(", ")}. Those are part of the baseline now, not candidates.`);
  }
}

// Runs `npm update` for the given names. On a curation-403 naming specific
// packages, holds those names and retries with the rest - a single 403 must
// not fail the whole update (rule 4, made deterministic instead of leaving the
// agent to recover by hand).
function resilientUpdate (ctx, subset) {
  const held403 = [];
  let names = subset;
  for (let pass = 0; names.length > 0 && pass < 10; pass += 1) {
    const { status, output } = runMerged(ctx, "npm", ["update", "--ignore-scripts", ...names]);
    if (status === 0) { return { ok: true, log: output, held403 }; }
    const kind = classifyInstallFailure(output);
    if (kind !== "curation-403") { return { ok: false, log: output, kind, held403 }; }
    const refused = new Set(curationTarballNames(output));
    if (refused.size === 0) { return { ok: false, log: output, kind, held403 }; }
    held403.push(...names.filter((name) => refused.has(name)));
    names = names.filter((name) => !refused.has(name));
  }
  if (names.length === 0) { return { ok: true, log: "all requested names held back by curation", held403 }; }
  return { ok: false, log: "exceeded curation-retry passes", kind: "curation-403", held403 };
}

// -euo pipefail, matching actions/update/action.yml's validate step and the
// staged dep-validate.sh wrapper. Same command string executed three places;
// a laxer shell here would let the bisect see green where the real validate
// step sees red (`npm test | tee log`, or `a; b`), and then attribute nothing.
// GNU timeout, not a Node timer: it kills the command's whole process group.
function validate (ctx) {
  const { status, output } = runMerged(ctx, ctx.timeoutBin, ["--kill-after=30", `${ctx.validateTimeout}s`, "bash", "-euo", "pipefail", "-c", ctx.validateCmd]);
  ctx.lastValidateLog = output;
  if (status === 124 || status === 137) { return "timeout"; }
  return status === 0 ? "pass" : "fail";
}

function trial (ctx, requested) {
  const { ledger } = ctx;
  // The accepted lockfile only matters to a name that needs another (oneWayNeeds),
  // so it is not parsed for a trial when nothing does - the common case.
  const accepted = ledger.needs.size > 0 ? parseLock(ctx.acceptedLock, "the accepted lockfile").packages ?? {} : null;
  const subset = holdStranded(ledger, expandToUnits(ledger, pruneSubset(ledger, requested)), accepted);
  if (subset.length === 0) { return; }
  registerIfOneUnit(ledger, subset);
  ctx.trialN += 1;
  const n = ctx.trialN;
  log(`dep-bisect: trial ${n}: ${subset.join(",")}`);

  restoreFrom(ctx, ctx.acceptedLock);

  const update = resilientUpdate(ctx, subset);
  for (const name of update.held403) { hold(ledger, name, "curation-403", "blocked by curation while resolving"); }
  if (!update.ok) {
    settleUpdateFailure(ledger, n, subset, update.kind, update.log);
    return;
  }

  // The probe asks npm for a report only when exit 1 needs corroborating, and
  // reads stdout alone: `npm audit` itself exits 1 whenever any vulnerability
  // remains, so only whether the JSON parses may decide.
  const audit = runMerged(ctx, "npm", ["audit", "fix", "--ignore-scripts"]);
  let auditReportReadable = false;
  if (audit.status === 1) {
    try {
      const probe = JSON.parse(runStdout("npm", ["audit", "--json"], { quietStderr: true }).stdout);
      auditReportReadable = probe?.metadata !== undefined && probe.metadata !== null && probe.metadata !== false;
    } catch {
      auditReportReadable = false;
    }
  }
  if (auditFixFailed(audit.status, audit.output, auditReportReadable)) {
    restoreFrom(ctx, ctx.acceptedLock);
    settleAuditFailure(ledger, n, subset, audit.output);
    return;
  }

  const violation = manifestAndRangeViolation(ctx);
  if (violation !== "") {
    // A full restore, so the violation itself is undone too.
    restoreFrom(ctx, ctx.acceptedLock);
    settleManifestViolation(ledger, n, subset, violation);
    return;
  }

  const lock = parseLock(readLock(), LOCKFILE);
  const acceptedLock = parseLock(ctx.acceptedLock, "the accepted lockfile");
  const before = lockDelta(acceptedLock, lock);
  let repair;
  try {
    repair = revertTerminalEntries(ledger, lock, acceptedLock, before);
  } catch (error) {
    if (!(error instanceof RepairError)) { throw error; }
    log(`dep-bisect: trial ${n}: could not repair the lockfile after reverting already-settled packages: ${error.message}`);
    restoreFrom(ctx, ctx.acceptedLock);
    settleRepairFailure(ledger, n, subset, error.message, error.edges);
    return;
  }
  const { delta, reverted, settled, restored, pruned, reflagged } = repair;
  // The revert rewrites package-lock.json only, so node_modules still holds
  // the version the lockfile no longer records. Validating in that state
  // breaks I1/I2 in both directions: a failure gets blamed on whatever else is
  // in the subset, and a pass promotes a lockfile that was never actually
  // installed to the accepted set.
  if (reverted) {
    // From what was reverted, not the version-only delta: a git package that
    // moved commit under the same version is settled too, and has a name.
    const names = uniqueSorted(settled.map((key) => key.split("node_modules/").at(-1)));
    log(`dep-bisect: trial ${n}: reverted already-settled ${names.join(", ")}; restored ${restored.length} dependency entr${restored.length === 1 ? "y" : "ies"} from the accepted lockfile, pruned ${pruned.length}, reflagged ${reflagged.length}`);
    writeFileSync(LOCKFILE, `${JSON.stringify(lock, null, 2)}\n`);
    const ci = runMerged(ctx, "npm", ["ci", "--ignore-scripts"]);
    if (ci.status !== 0) {
      // The repair checks every edge, so npm refusing it means something the
      // repair does not model. Hold, with npm's own words, rather than lose
      // the whole run to one trial.
      log(ci.output);
      log([
        `dep-bisect: trial ${n}: npm ci refused the repaired lockfile after reverting already-settled ${names.join(", ")}; holding`,
        `restored: ${restored.join(" ") || "(none)"}`,
        `pruned: ${pruned.join(" ") || "(none)"}`,
        `reflagged: ${reflagged.join(" ") || "(none)"}`
      ].join("\n"));
      restoreFrom(ctx, ctx.acceptedLock);
      // Only npm's refusal of the lockfile itself is the repair's; a timeout,
      // a registry error or curation is an install failure like any other.
      if (/^npm error code EUSAGE|^npm error Missing: .* from lock file/m.test(ci.output)) {
        settleRepairFailure(ledger, n, subset, logExcerpt(ci.output));
      } else {
        settleUpdateFailure(ledger, n, subset, classifyInstallFailure(ci.output), ci.output);
      }
      return;
    }
  }

  const result = validate(ctx);
  if (result === "pass") {
    ctx.acceptedLock = readLock();
    settlePass(ledger, n, subset, delta);
  } else if (result === "timeout") {
    settleTimeout(ledger, n, subset);
  } else {
    settleFail(ledger, n, subset, delta, ctx.lastValidateLog);
  }
}

function finalize (ctx) {
  restoreFrom(ctx, ctx.acceptedLock);
  ctx.finalResult = validate(ctx);
  if (ctx.finalResult !== "pass") {
    holdAcceptedAtFinalize(ctx.ledger);
    restoreFrom(ctx, ctx.headLock);
  }
}

function writeReport (ctx, outcome) {
  const report = buildReport({
    outcome,
    ledger: ctx.ledger,
    finalValidated: ctx.finalResult ?? "n/a",
    finalLog: ctx.lastValidateLog,
    budgetSeconds: ctx.budgetSeconds,
    usedSeconds: nowSeconds() - ctx.t0,
    trialsRun: ctx.trialN,
    baseRef: ctx.baseRef,
    baseSha: ctx.baseSha,
    baselineCleared: ctx.baselineCleared
  });
  try {
    writeFileSync(ctx.reportPath, `${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    die("::error::dep-bisect: failed to produce a valid JSON report", error.message);
  }
}

// ---------------------------------------------------------------------------
// main

function run (ctx) {
  // Must run before anything else, and specifically before the first
  // restoreFrom: that does a checkout to guarantee every trial starts from a
  // fully clean tree, which would otherwise silently discard a pre-existing
  // dirty file here instead of surfacing it.
  if (!assertOnlyLockfileDirty(ctx)) {
    log("::error::dep-bisect: working tree is dirty outside package-lock.json at startup - aborting");
    writeReport(ctx, "aborted");
    return 2;
  }

  const fullLock = readLock();
  ctx.fullLock = fullLock;
  // The baseline lockfile. Resolve the ref to a commit first so the error for a
  // ref that was never fetched names the ref, not a bare "could not read".
  const sha = runStdout("git", ["rev-parse", "--verify", "--quiet", `${ctx.baseRef}^{commit}`]);
  if (sha.status !== 0) { die(`::error::dep-bisect: --base '${ctx.baseRef}' is not a commit in this repository (not fetched?)`); }
  ctx.baseSha = sha.stdout.trim();
  // `<sha>:<path>` is root-relative, so a subdirectory project needs its prefix.
  const show = spawnSync("git", ["show", `${ctx.baseSha}:${ctx.gitPrefix}${LOCKFILE}`], { maxBuffer: 256 * 1024 * 1024, stdio: ["inherit", "pipe", "ignore"] });
  if (exitStatus(show) !== 0) { die(`::error::dep-bisect: could not read package-lock.json from ${ctx.baseRef} (${ctx.baseSha})`); }
  ctx.headLock = show.stdout;

  // Clear a curation block on the base before anything is compared against it.
  clearBlockedBaseline(ctx);

  const baseLock = parseLock(ctx.headLock, `package-lock.json at ${ctx.baseRef}`);
  const prLock = parseLock(fullLock, LOCKFILE);
  const changed = lockDelta(baseLock, prLock);
  ctx.ledger = newLedger(changed);

  if (changed.length === 0 && ctx.baselineCleared.length > 0) {
    // The PR's only change is the curation unblock itself, so the cleared
    // baseline IS the head - and validation failed on it. Nothing here can be
    // held back (the old versions cannot be installed): the unblock needs a fix.
    log("::error::dep-bisect: this PR's only change is the curation unblock of the baseline, and validation fails with it - the unblocked versions need a code fix or a human");
    restoreFrom(ctx, ctx.headLock);
    validate(ctx);   // for the report's final.log_excerpt
    restoreFrom(ctx, fullLock);
    writeReport(ctx, "baseline-red");
    return 0;
  }
  if (changed.length === 0) {
    log(`::error::dep-bisect: validate failed but package-lock.json is unchanged from ${ctx.baseRef} - not a dependency issue`);
    writeReport(ctx, "aborted");
    return 2;
  }

  // Baseline precondition (defect #1): validate the UNCHANGED lockfile before
  // attributing anything. clearBlockedBaseline usually installed it already;
  // install again only if it did not, or the tree no longer matches.
  if (!(ctx.baselineInstalled && readLock().equals(ctx.headLock))) {
    restoreFrom(ctx, ctx.headLock);
  }

  // Record what is ALREADY out of range here, before anything is attributed.
  // Those names stay excluded from every later range check: they are the
  // repo's pre-existing state, not something a trial did, and treating them as
  // an invariant breach used to abort the run and leave the consumer with no
  // repair path at all. A dirty package.json still aborts unconditionally.
  const atBaseline = rangeViolations() ?? [];
  ctx.baselineRangeViolations = new Set(atBaseline);
  if (atBaseline.length > 0) {
    log(`::warning::dep-bisect: baseline (${ctx.baseRef}) already resolves these outside their declared range, so they are not attributable to this PR: ${atBaseline.join(", ")}`);
  }

  if (manifestAndRangeViolation(ctx) !== "") {
    log(`::error::dep-bisect: baseline (${ctx.baseRef}) itself violates the manifest/range invariant - aborting`);
    restoreFrom(ctx, fullLock);
    writeReport(ctx, "aborted");
    return 2;
  }
  if (validate(ctx) !== "pass") {
    restoreFrom(ctx, fullLock);
    writeReport(ctx, "baseline-red");
    return 0;
  }

  ctx.acceptedLock = ctx.headLock;

  // Every package in the delta is a candidate - there is no exclusion step. The
  // delta is known non-empty (an unchanged lockfile aborted above).
  const allNames = deltaNames(changed);
  if (allNames.length === 1) {
    ctx.ledger.culprits.push(culpritEntry(changed, allNames[0], 0, "baseline is green and this is the only package that changed"));
  } else {
    // Seed by coupling group: each group npm can only move whole is a pin group
    // from the first trial, so it is never split or settled a member at a time.
    for (const group of couplingGroups(baseLock.packages, prLock.packages, allNames)) {
      for (const name of group) { ctx.ledger.unitOf.set(name, group.join(",")); }
      if (group.length > 1) {
        registerUnit(ctx.ledger, group);
        log(`dep-bisect: coupling group (npm moves these only together, so they are tried as one): ${group.join(", ")}`);
      }
    }
    ctx.ledger.needs = oneWayNeeds(baseLock.packages, prLock.packages, allNames, ctx.ledger.needEdges);
    const ordered = [...allNames].sort((a, b) => byCodepoint(ctx.ledger.unitOf.get(a), ctx.ledger.unitOf.get(b)) || byCodepoint(a, b));
    for (const half of splitIntoTwo(ordered, ctx.ledger)) { queuePush(ctx.ledger, half); }
  }

  let budgetExhausted = false;
  let lastTrialCost = 60;
  do {
    while (ctx.ledger.queue.length > 0) {
      const estimate = nowSeconds() - ctx.t0 + lastTrialCost + ctx.validateTimeout + 60;
      if (estimate > ctx.budgetSeconds) {
        budgetExhausted = true;
        break;
      }
      const subset = ctx.ledger.queue.shift();
      const started = nowSeconds();
      trial(ctx, subset);
      lastTrialCost = nowSeconds() - started;
      if (lastTrialCost < 0) { lastTrialCost = 60; }
    }
  } while (!budgetExhausted && retryNotIsolatable(ctx.ledger));
  if (budgetExhausted) { holdQueued(ctx.ledger); }

  finalize(ctx);

  // I3: every name in the original changed set must land in exactly one
  // bucket. A violation here means the algorithm itself has a bug - fail
  // loudly rather than hand back a report that lies about that.
  const missing = unaccountedNames(ctx.ledger, allNames);
  if (missing.length > 0) {
    log(`::error::dep-bisect: accounting invariant violated - these names never reached a terminal state: ${missing.join(" ")}`);
    writeReport(ctx, "aborted");
    return 2;
  }

  writeReport(ctx, budgetExhausted ? "budget-exhausted" : "culprits");
  return 0;
}

export function main (argv) {
  const options = parseArgs(argv);
  if (options.error) {
    log(`::error::dep-bisect: ${options.error}`);
    log(USAGE);
    return 2;
  }

  for (const command of ["git", "npm", "bash"]) {
    if (!commandExists(command)) {
      log(`::error::dep-bisect: required command not found: ${command}`);
      return 2;
    }
  }
  // GNU coreutils `timeout`, which is what bounds a single validate run. On the
  // runners it is `timeout`; macOS ships no BSD equivalent, so a hand-run there
  // needs coreutils (`brew install coreutils`) and gets it as `gtimeout`.
  const timeoutBin = ["timeout", "gtimeout"].find(commandExists);
  if (timeoutBin === undefined) {
    log("::error::dep-bisect: required command not found: timeout (on macOS: brew install coreutils)");
    return 2;
  }

  if (!existsSync(LOCKFILE)) { log("::error::dep-bisect: no package-lock.json in the current directory"); return 2; }
  if (!existsSync("package.json")) { log("::error::dep-bisect: no package.json in the current directory"); return 2; }
  if (spawnSync("git", ["rev-parse", "--git-dir"], { stdio: "ignore" }).status !== 0) {
    log("::error::dep-bisect: not a git repository");
    return 2;
  }

  const ctx = {
    validateCmd: options.validate,
    reportPath: options.report,
    baseRef: options.base,
    baseSha: "",
    budgetSeconds: options.budgetSeconds,
    validateTimeout: options.validateTimeout,
    timeoutBin,
    t0: nowSeconds(),
    workDir: mkdtempSync(path.join(os.tmpdir(), "dep-bisect-")),
    headLock: null,
    acceptedLock: null,
    baselineCleared: [],
    baselineInstalled: false,
    baselineRangeViolations: new Set(),
    lastValidateLog: "",
    finalResult: null,
    trialN: 0,
    ledger: newLedger([]),
    gitPrefix: runStdout("git", ["rev-parse", "--show-prefix"]).stdout.trim(),
    fullLock: null
  };
  let code = 2;
  try {
    code = run(ctx);
    return code;
  } catch (error) {
    if (error instanceof BisectExit) { code = error.code; return code; }
    log(`::error::dep-bisect: unexpected failure: ${error.stack ?? error}`);
    return code;
  } finally {
    // On any abnormal exit (2: an install failed mid-trial, a revert
    // went wrong, an invariant broke) put the PR's full lockfile back, so a
    // trial's half-way lockfile is never left for the agent's first checkpoint
    // to save - and push. Checkout first, so a stray tracked-file write is
    // undone without clobbering the restored lockfile. Only once the full
    // lockfile was read: the startup dirty-tree abort must leave the tree as
    // it found it.
    // node_modules is re-synced to it as well (best effort - the exit code
    // stands either way): it still holds whatever trial or accepted set was
    // installed last, and the survey's `npm outdated` and the agent's first
    // checkpoint would otherwise read a tree the lockfile does not describe.
    // Bounded at 10 minutes: this runs outside the bisect's own budget, and a
    // hung registry must not hold the step until the job's timeout.
    // A SIGTERM/SIGINT never reaches here (Node exits without running
    // `finally`); restoring the lockfile then is the caller's job.
    if (code !== 0 && ctx.fullLock !== null) {
      gitCheckoutAll();
      writeFileSync(LOCKFILE, ctx.fullLock);
      const ci = spawnSync("npm", ["ci", "--ignore-scripts"], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
      if (exitStatus(ci) !== 0) {
        log(`::warning::dep-bisect: npm ci after restoring the PR's lockfile failed (exit ${exitStatus(ci)}); node_modules may not match package-lock.json`);
      }
    }
    rmSync(ctx.workDir, { recursive: true, force: true });
  }
}

function invokedDirectly () {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = main(process.argv.slice(2));
}
