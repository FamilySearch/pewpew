#!/usr/bin/env node
// The deterministic half of pewpew's monthly node dependency update.
//
// Adapted from fs-eng/perfqa-update's actions/update/dependency-update.mjs
// (PERF-4551 / PERF-4615) for a public, multi-project monorepo that installs
// from registry.npmjs.org:
//   - runs against ONE project (`--project <path>`); the workflow loops over
//     the projects listed in .github/dependency-update.json
//   - no Artifactory / curation handling - there is no curation here
//   - emits every out-of-range version (majors, and pinned packages with a
//     newer minor) as a machine-readable list for the repair agent, annotated
//     with the repo's hold list. Taking a major is the AGENT's job in this
//     repo, so this half surveys them; it never applies them.
//
// Everything about the in-range update itself is unchanged from upstream and
// enforced rather than assumed: package.json is never modified (`npm update`
// without --save, `npm audit fix` without --force, both checked afterwards),
// and the declared range is the only thing that decides what may move HERE.
// A pinned package therefore shows up under "Out-of-range versions available"
// every month - which is the standing reminder that moving it is a deliberate
// range change, and exactly the list the agent works from.
//
// What `npm update` left behind and what holds it (perfqa-update PERF-4730),
// including packages that pin each other (PERF-4830), and escaped table cells
// were ported from FamilySearch/active-monitoring's copy of this script (#102,
// PERF-4615), with an explicit check that the packages moved together can
// find each other at their new versions. The audit-fix gate stays this repo's own
// inline rule (no classify.mjs). Left out: the age gate, curation and nested
// lockfiles, none of which exist here.
//
// Runs from the repository root. Needs node, npm, git and jq on PATH. Imports
// nothing from node_modules, so it does not care what the project installs.
//
// Usage: node .github/scripts/dependency-update.mjs --project <path> [--dry-run]
//   --project   a `projects[].path` from .github/dependency-update.json ("." is the root workspace)
//   --dry-run   report what would be updated without changing anything
// Env:
//   PR_BODY_FILE   markdown fragment for this project (default <tmpdir>/deps-<slug>-body.md)
//   REPORT_FILE    JSON report for this project (default <tmpdir>/deps-<slug>-report.json)
// The report is the contract with the workflow and the agent:
//   { schema: 2, project, slug, hasChanges, validate, updated[], heldByRange[], outOfRange[], audit, auditFixHeldBack }
//   updated[] rows: { name, from, to, type, unblocks?: [names] } - type "indirect" for a pinner 2b moved
//   heldByRange[] rows: { name, current, wanted, type, blockedBy: [{ name, range, unverified? }], undone? }
//     undone: why the pass that tried to move it together with what pins it was undone
//     notTried: why it was not tried with what pins it - its partner could not be installed with it
//   outOfRange[] rows: { name, type, wanted, latest, crossesMajor, held: <reason>|null }
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import console from "node:console";
import { execSync, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const DRY_RUN = process.argv.includes("--dry-run");
const projectArgIndex = process.argv.indexOf("--project");
if (projectArgIndex === -1 || !process.argv[projectArgIndex + 1]) {
  console.error("usage: dependency-update.mjs --project <path> [--dry-run]");
  process.exit(2);
}

// ---------------------------------------------------------------------------
// Config - one file at the repo root, read the same way by the workflow, this
// script and the repair agent's wrappers, so the three can never disagree
// about which projects exist or how each is validated.

const ROOT = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
const CONFIG_PATH = path.join(ROOT, ".github", "dependency-update.json");

function loadConfig () {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`${CONFIG_PATH} is missing. Every project must be listed there with its validate command.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch (error) {
    throw new Error(`${CONFIG_PATH} is not valid JSON: ${error.message}`, { cause: error });
  }
  if (!Array.isArray(parsed.projects) || parsed.projects.length === 0) {
    throw new Error(`${CONFIG_PATH}: "projects" must be a non-empty array of { path, validate }`);
  }
  for (const p of parsed.projects) {
    if (typeof p?.path !== "string" || typeof p?.validate !== "string" || p.validate.trim() === "") {
      throw new Error(`${CONFIG_PATH}: every project needs a string "path" and a non-empty "validate" - no default is assumed`);
    }
  }
  const holds = parsed.holdMajors ?? {};
  if (typeof holds !== "object" || Array.isArray(holds) || Object.values(holds).some((v) => typeof v !== "string" || v.trim() === "")) {
    throw new Error(`${CONFIG_PATH}: "holdMajors" must map package name -> reason (non-empty string)`);
  }
  return { projects: parsed.projects, holdMajors: holds };
}

const config = loadConfig();

function normaliseProject (raw) {
  const trimmed = raw.replace(/^\.\//, "").replace(/\/+$/, "");
  return trimmed === "" ? "." : trimmed;
}
const PROJECT = normaliseProject(process.argv[projectArgIndex + 1]);
const projectConfig = config.projects.find((p) => normaliseProject(p.path) === PROJECT);
if (!projectConfig) {
  throw new Error(`--project ${PROJECT} is not listed in ${CONFIG_PATH} (have: ${config.projects.map((p) => p.path).join(", ")})`);
}
const SLUG = PROJECT === "." ? "root" : PROJECT.replaceAll("/", "__");
const VALIDATE = projectConfig.validate.trim();
// Resolved now, against the caller's cwd: the chdir below would otherwise
// re-root a relative path (.github/aw/...) inside the project directory.
const PR_BODY_FILE = path.resolve(process.env.PR_BODY_FILE || path.join(os.tmpdir(), `deps-${SLUG}-body.md`));
const REPORT_FILE = path.resolve(process.env.REPORT_FILE || path.join(os.tmpdir(), `deps-${SLUG}-report.json`));

process.chdir(path.join(ROOT, PROJECT));
if (!existsSync("package-lock.json")) {
  throw new Error(`${PROJECT}: no package-lock.json here - every listed project must be an npm project with a committed lockfile`);
}
console.log(`Project: ${PROJECT} (slug ${SLUG}); validate: ${VALIDATE}`);

// ---------------------------------------------------------------------------
// npm / git helpers

// npm outdated/audit/ls exit non-zero when they find anything; the JSON is
// still on stdout, so only a missing/empty stdout is a real failure.
function runJson (command) {
  let stdout;
  try {
    stdout = execSync(command, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    if (typeof error.stdout !== "string" || error.stdout.trim() === "") { throw error; }
    stdout = error.stdout;
  }
  return JSON.parse(stdout.trim() || "{}");
}

function run (command) {
  execSync(command, { encoding: "utf8", stdio: "inherit" });
}

// Captures both streams AND echoes both, success or not: execSync returns only
// stdout on success, so npm's warnings (peer overrides, deprecations) on a
// successful run used to vanish from the log.
// A string runs through the shell; an array runs without one, for arguments
// that carry range syntax (`^`, `>=`, `||`, spaces) the shell would mangle.
function runWithOutput (command) {
  const options = { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] };
  const result = Array.isArray(command)
    ? spawnSync(command[0], command.slice(1), options)
    : spawnSync(command, { ...options, shell: true });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? (result.error ? String(result.error.message) : "");
  if (stdout) { process.stdout.write(stdout); }
  if (stderr) { process.stderr.write(stderr); }
  // No exit status means npm never exited on its own: killed by a signal (e.g. the OOM killer),
  // never started, or stopped at maxBuffer (ENOBUFS). Report -1 and the cause, never a status npm
  // could have meant - for `npm audit fix` a 1 is the benign "vulnerabilities remain".
  if (!Number.isInteger(result.status)) {
    return { status: -1, cause: result.error?.code ?? result.signal ?? undefined, stdout, stderr };
  }
  return { status: result.status, stdout, stderr };
}

function npmOutdated () {
  // `npm outdated --json` reports an ARRAY for a name that is outdated in more
  // than one location - routine in a workspaces repo. An array carries no
  // `.wanted`/`.current` of its own, so collapse to one entry per name,
  // preferring one that actually moves and is not a workspace link: a link
  // chosen here would get the whole name dropped as a workspace below, hiding
  // a registry copy of the same name nested in another workspace. Among those,
  // the root copy (node_modules/<name>) wins whatever order npm lists them in:
  // it is the copy step 2b works on, so a held hoisted pair must not be hidden
  // behind a nested copy npm happened to list first.
  const raw = runJson("npm outdated --json");
  return Object.fromEntries(Object.entries(raw).map(([name, info]) => {
    const entries = [].concat(info ?? []);
    const movable = entries.filter((e) => e && e.wanted && e.current && e.wanted !== e.current
      && !lockAtStart[outdatedKey(name, e.location)]?.link);
    const moving = movable.find((e) => outdatedKey(name, e.location) === `node_modules/${name}`) ?? movable[0];
    return [name, moving ?? entries[0] ?? {}];
  }));
}

// npm audit prints a JSON error document (registry, auth or network failure)
// with a non-zero exit, and runJson accepts any JSON on stdout - so a report
// without vulnerability metadata is a failed audit, never a clean one.
function auditVulnerabilityCounts () {
  const report = runJson("npm audit --json");
  const counts = report.metadata?.vulnerabilities;
  if (!counts) {
    throw new Error(`npm audit produced no vulnerability metadata: ${JSON.stringify(report.error ?? report).slice(0, 500)}. Nothing was committed.`);
  }
  return counts;
}

function lockfileChanged () {
  return execSync("git diff --name-only -- package-lock.json", { encoding: "utf8" }).trim().length > 0;
}

// The semver "major" of a version, with 0.x treated the way `^` treats it:
// 0.6 -> 0.7 is a breaking change, so it counts as crossing a major.
function majorOf (version) {
  const m = /^v?(\d+)\.(\d+)/.exec(version || "");
  if (!m) { return null; }
  return m[1] === "0" ? `0.${m[2]}` : m[1];
}

// ---------------------------------------------------------------------------
// The range contract, checked rather than assumed. Every tracked package.json
// under this project (for the root workspace that includes every workspace
// member's) is snapshotted, and every exit path checks they all still match.

function trackedManifests () {
  try {
    const listed = execSync("git ls-files -z", { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const paths = listed.split("\0").filter((p) => p === "package.json" || p.endsWith("/package.json"));
    if (paths.length > 0) { return paths; }
  } catch {
    // not a git checkout - the local manifest still matters
  }
  return ["package.json"];
}

const MANIFEST_PATHS = trackedManifests();
const MANIFESTS_AT_START = new Map(MANIFEST_PATHS.map((p) => [p, readFileSync(p, "utf8")]));
const packageJson = JSON.parse(MANIFESTS_AT_START.get("package.json") ?? readFileSync("package.json", "utf8"));
if (MANIFEST_PATHS.length > 1) {
  console.log(`Watching ${MANIFEST_PATHS.length} tracked package.json files for changes: ${MANIFEST_PATHS.join(", ")}`);
}

function assertManifestUnchanged (step) {
  const changed = [...MANIFESTS_AT_START]
    .filter(([file, contents]) => !existsSync(file) || readFileSync(file, "utf8") !== contents)
    .map(([file]) => file);
  if (changed.length > 0) {
    throw new Error(`${step} modified ${changed.join(", ")}. Only package-lock.json may change in this half:`
      + " a range bump is the repair agent's decision, in the same pull request but by a different hand. Nothing was committed.");
  }
}

// Depth 1, not 0: a workspace's own direct dependencies are its children here.
// At depth 0 npm flags only the hoisted copies, so a workspace's nested copy
// (controller/node_modules/x) could leave its range unseen.
// A failed `npm ls` can still print JSON - an `error` object and no tree. That
// is not an empty tree: treating it as one would let a pass whose ranges were
// never checked stand. A tree that comes with problems (ELSPROBLEMS) still has
// `dependencies`, and is checked as usual. Same rule as the audit report below.
function directDeps () {
  const tree = runJson("npm ls --json --depth=1 --long=false");
  if (tree.error && !tree.dependencies) {
    throw new Error(`npm ls produced no dependency tree: ${JSON.stringify(tree.error).slice(0, 500)}. Nothing was committed.`);
  }
  return tree.dependencies || {};
}

// Direct dependencies whose resolved version no longer satisfies the declared
// range: `npm ls` marks each `invalid: "<range> from <project or workspace>"`.
// Each workspace entry (`resolved: "file:../<dir>"`) is checked for its own
// direct dependencies too; one that is the hoisted copy already flagged at the
// top level is not counted twice.
function outOfRangeDirectDeps (deps) {
  const violations = [];
  for (const [name, info] of Object.entries(deps)) {
    if (info && typeof info.invalid === "string") {
      violations.push({ name, resolved: info.version || null, invalid: info.invalid });
    }
    if (typeof info?.resolved !== "string" || !info.resolved.startsWith("file:")) { continue; }
    for (const [dep, child] of Object.entries(info.dependencies || {})) {
      if (!child || typeof child.invalid !== "string") { continue; }
      if (deps[dep]?.invalid === child.invalid && deps[dep]?.version === child.version) { continue; }
      violations.push({ name: `${dep} (in ${name})`, resolved: child.version || null, invalid: child.invalid });
    }
  }
  return violations;
}

function dependencyType (name) {
  if (packageJson.devDependencies?.[name]) { return "devDep"; }
  if (packageJson.optionalDependencies?.[name]) { return "optionalDep"; }
  if (packageJson.dependencies?.[name]) { return "dep"; }
  return "workspace"; // declared by a workspace member rather than this manifest
}

// ---------------------------------------------------------------------------
// 1. Snapshot: what is outdated, what is vulnerable

// The lockfile as `npm ci` left it - read before the snapshot, which needs it
// to tell a workspace link from a registry copy.
const lockAtStart = JSON.parse(readFileSync("package-lock.json", "utf8")).packages || {};
const lockKeysAtStart = Object.keys(lockAtStart);
const snapshot = npmOutdated();

// The lockfile key of the copy `npm outdated` reported. In a workspaces repo
// that need not be the root copy: a workspace can hold its own nested copy
// (controller/node_modules/x). `location` is an absolute path, which npm may
// partly redact (`***`), so it is matched to the lockfile key it ends with -
// the longest, so a nested copy is not mistaken for the hoisted one. With no
// usable location it is taken to be the root copy.
function outdatedKey (name, location) {
  const loc = (location || "").split(path.sep).join("/");
  const matches = lockKeysAtStart.filter((k) => k.endsWith(`node_modules/${name}`) && (loc === k || loc.endsWith(`/${k}`)));
  return matches.sort((a, b) => b.length - a.length)[0] ?? `node_modules/${name}`;
}

// A workspace is a link in the lockfile: `npm outdated` compares it with the
// registry's copy of the same name (@fs/ppaas-common here against
// the version published), but nothing `npm update` does can move a link, so
// it would only ever be reported as held by nothing - and trigger a retry pass
// for it. Its version is the repo's own source. npmOutdated() already chose a
// non-link copy where npm reported one, so this drops only a name whose every
// outdated copy is a link; a registry copy nested elsewhere still counts.
const updatable = Object.entries(snapshot).filter(([name, info]) =>
  info.wanted && info.current && info.wanted !== info.current && !lockAtStart[outdatedKey(name, info.location)]?.link);
// What holds a package back, and the 2b passes, are worked out for its root
// copy (blockersOf). A package npm reported at a nested copy is still updated
// and reported, but is never a 2b candidate: its holders would be the root
// copy's, which is a different package version.
const atRootCopy = new Set(updatable.filter(([name, info]) => outdatedKey(name, info.location) === `node_modules/${name}`).map(([name]) => name));
const auditBefore = auditVulnerabilityCounts();

// Violations are always measured against the tree as `npm ci` left it: a
// pre-existing out-of-range state is not something this run caused.
const depsAtStart = DRY_RUN ? {} : directDeps();
const violationsAtStart = outOfRangeDirectDeps(depsAtStart);
if (violationsAtStart.length > 0) {
  console.log("Already out of range before this run started (pre-existing, not caused here, not reverted):");
  for (const { name, resolved, invalid } of violationsAtStart) {
    console.log(`  ${name}: resolved ${resolved}, but package.json declares ${invalid}`);
  }
}
function newOutOfRangeDirectDeps (deps) {
  const already = new Set(violationsAtStart.map((v) => v.name));
  return outOfRangeDirectDeps(deps).filter((v) => !already.has(v.name));
}

// ---------------------------------------------------------------------------
// 2. In-range update. No --save; --ignore-scripts because these versions are
//    brand new and unvetted, and install time is where supply-chain
//    compromises land.

const packageNames = updatable.map(([name]) => name);
// package-lock.json as it was just before `npm update`, for "what did it
// actually move" below. null when it did not run (dry run, nothing updatable).
let lockBeforeUpdate = null;
if (updatable.length > 0) {
  console.log(`${DRY_RUN ? "[dry-run] Would update" : "Updating"} ${packageNames.length} packages within their declared ranges:`);
  for (const [name, info] of updatable) {
    console.log(`  ${name}: ${info.current} -> ${info.wanted} (${dependencyType(name)})`);
  }
  if (!DRY_RUN) {
    const beforeUpdate = Object.fromEntries(["package-lock.json", ...MANIFEST_PATHS].map((file) => [file, readFileSync(file, "utf8")]));
    lockBeforeUpdate = beforeUpdate["package-lock.json"];
    run(`npm update --ignore-scripts ${packageNames.join(" ")}`);
    assertManifestUnchanged("npm update");
    const updateViolations = newOutOfRangeDirectDeps(directDeps());
    if (updateViolations.length > 0) {
      for (const [file, contents] of Object.entries(beforeUpdate)) { writeFileSync(file, contents); }
      try { run("npm ci --ignore-scripts"); } catch { /* the throw below is the error that matters */ }
      throw new Error("npm update resolved "
        + updateViolations.map((v) => `${v.name} to ${v.resolved}, outside the declared ${v.invalid}`).join("; ")
        + ". The declared range in package.json is the contract, so there is nothing publishable here."
        + " The tree was restored and nothing was committed.");
    }
  }
} else {
  console.log("No in-range updates reported by npm outdated.");
}

// What `npm update` actually moved (perfqa-update PERF-4615,
// fs-eng/ppaas-controller#523). `updatable` is the PLAN - `npm outdated`'s
// "wanted" before the update - and npm exits 0 when it cannot reach a wanted
// version because a dependent's own range holds the package back (vitest and
// @vitest/coverage-v8 exact-peer each other). Those used to vanish from the
// PR body: not updated, and after the update `latest === wanted` for them, so
// "Out-of-range" skipped them too. Compared in the lockfile: a planned package
// moved when the copy `npm outdated` planned did (plannedMove), root and
// workspaces alike. lockMove's any-copy comparison is kept for the indirect
// dependencies 2b moves, which `npm outdated` never planned.
function lockPackages (lockText) {
  return JSON.parse(lockText).packages || {};
}

function lockCopies (packages, name) {
  return new Map(Object.entries(packages)
    .filter(([key]) => key === `node_modules/${name}` || key.endsWith(`/node_modules/${name}`))
    .map(([key, value]) => [key, value.version]));
}

// {from, to} for a name between two lockfiles' packages, or null if no copy
// changed.
function lockMove (before, after, name) {
  const copiesBefore = lockCopies(before, name);
  const copiesAfter = lockCopies(after, name);
  const changed = [...new Set([...copiesBefore.keys(), ...copiesAfter.keys()])].filter((k) => copiesBefore.get(k) !== copiesAfter.get(k));
  if (changed.length === 0) { return null; }
  const key = changed.includes(`node_modules/${name}`) ? `node_modules/${name}` : changed[0];
  return { from: copiesBefore.get(key), to: copiesAfter.get(key) ?? "removed" };
}

// Did the copy `npm outdated` planned move? Not "did any copy of the name":
// an unrelated copy moving would otherwise hide a held one, and it would miss
// step 2b. Judged by where that copy's location resolves now (resolveKey from
// the package or workspace that owns it), so a nested copy npm deduped into
// the hoisted one reports the version the owner now gets, not "removed".
// Each lockfile parsed once per tally, not once per package. A dry run
// installs nothing, so it reports the plan.
function plannedMove (before, now, name, location) {
  const key = outdatedKey(name, location);
  const owner = key.slice(0, -`node_modules/${name}`.length).replace(/\/$/, "");
  const toKey = resolveKey(now, owner, name);
  const from = before[key]?.version;
  const to = toKey ? now[toKey].version : "removed";
  return from === to ? null : { from, to };
}

function tallyMoves () {
  const before = lockBeforeUpdate ? lockPackages(lockBeforeUpdate) : null;
  const now = before ? lockPackages(readFileSync("package-lock.json", "utf8")) : null;
  const tally = { moved: [], held: [] };
  for (const [name, info] of updatable) {
    const move = now ? plannedMove(before, now, name, info.location) : { from: info.current, to: info.wanted };
    if (move) {
      tally.moved.push({ name, from: move.from ?? info.current, to: move.to, type: dependencyType(name) });
    } else {
      tally.held.push({ name, current: info.current, wanted: info.wanted, type: dependencyType(name) });
    }
  }
  return tally;
}
let { moved, held: heldByRange } = tallyMoves();
if (heldByRange.length > 0) {
  console.log(`npm update left ${heldByRange.length} planned package(s) where they were:`);
  for (const h of heldByRange) { console.log(`  ${h.name}: stays ${h.current} (its own range allows ${h.wanted})`); }
}

// ---------------------------------------------------------------------------
// 2b. Unstick what `npm update` could not move on its own (perfqa-update
//     PERF-4730, fs-eng/ppaas-controller#525). A held package is pinned by
//     whatever depends on it with a range its wanted version does not satisfy.
//     Two of those npm can still move, given the right command, and a third
//     needs nothing but a second try:
//       - `npm update` does not always converge in one run. A package whose
//         peer moved in the same run can be left behind with nothing pinning
//         it; running it again for the held names moves it.
//       - an INDIRECT dependent (typescript-eslint exact-pinning
//         @typescript-eslint/*), or a nested copy of a direct one. It is not a
//         package.json name, so it was never named to `npm update`; naming it
//         lets npm move it within its own parent's range, and what it pins
//         with it.
//       - planned packages that pin EACH OTHER (vitest and
//         @vitest/coverage-v8, declared by the controller workspace).
//         `npm update` moves neither; `npm install` of both at their wanted
//         versions resolves them together. It rewrites package.json and the
//         lockfile's root entry, so both are put back byte for byte - the
//         versions it chose are `npm outdated`'s wanted, which the declared
//         ranges already admit.
//     Anything else stays held, with the dependent doing the holding named: a
//     direct dependency already at its range's version moves when it
//     releases, not before. So when every held package is explained by one of
//     those, no pass runs at all.
//
//     Each pass is all or nothing. If npm fails, or the range contract or the
//     manifests do not survive it, the pass is undone and its packages are
//     reported held - `npm update` already produced something publishable,
//     and this is an improvement on it, not a condition for it.
//
//     Unlike upstream (a single-package repo), this is a workspaces monorepo,
//     and upstream's install of the pair with package.json's own ranges did
//     not move it in active-monitoring, which has the same shape (measured on
//     npm 11.19, 2026-10-28), nor here (#438, 2026-11-02 - vitest and
//     @vitest/coverage-v8 5.0.3 were logged as moving to 5.0.5 but stayed):
//       - `npm install vitest@^5.0.0` is "up to date": a locked version that
//         already satisfies the requested range stays. So the pair is
//         installed at its exact wanted version instead.
//       - with `-w controller` (the workspace that declares them) the exact
//         versions install, but split: vitest hoisted to the root's
//         node_modules and @vitest/coverage-v8 nested in
//         controller/node_modules, where vitest cannot find it ("Cannot find
//         package '@vitest/coverage-v8'" on every controller test). So it
//         runs at the root, and the result is checked (splitPair): every
//         copy of a pair member at its new version must find each partner, at
//         its new version, through Node's lookup, and the root copies the
//         plan named must be the ones that moved. A split is undone like any
//         other failed pass, and each group that pins each other gets its own
//         pass, so one pair's failure never undoes another's.
//       - at the root, npm records them as the root's own dependencies,
//         dropping their `dev` flags. Once the declarations are put back, a
//         plain `npm install` re-derives the flags from the manifests; after
//         it, only the pair's versions and their own dependencies differ.
//     And "is it declared directly" reads the workspaces' lockfile entries too,
//     since most packages here are declared by a workspace, not the root.

// What may be handed to npm as a package name: what `npm update` is given,
// and the name `npm view` is asked about (an alias entry's lockfile `name`).
// Lockfile keys and names are the repo's own, but `--registry=...` in either
// must not reach npm's argv as an option - the same guard dep-npm-update.sh
// applies. Capitals are allowed: legacy packages (JSONStream) still have them.
const PACKAGE_NAME = /^(@[A-Za-z0-9][\w.~-]*\/)?[A-Za-z0-9][\w.~-]*$/;

// Does `range` admit `version`? npm's own semver answers, through the
// registry: `npm view <name>@<range> version --json` prints what the range
// matches - a string for one version, an array for several, and an E404
// "No match found for version ..." for none. npm also says E404 for a package
// it cannot fetch ("Not Found - GET ..."); that is not an answer about the
// range. Anything but those three (a git or file spec, a registry error, a
// timeout, that other E404) is null: unknown. An unknown dependent is named
// under "Held by", flagged unverified, but never handed to a pass - a registry
// outage must not turn every dependent into something to update.
//
// npm 9 and 11 print the E404 as JSON on stdout; npm 10 prints only
// `npm error code E404` / `npm error 404 No match found for version ...` on
// stderr, so that is read as the same answer.
//
// The first call that gets no answer at all - not even a 404 - means the
// registry is unreachable: every later range is unknown at once, instead of
// another full timeout each.
const rangeMatches = new Map();
let rangeWarningShown = false;
let registryDown = false;
function rangeAdmits (name, range, version) {
  const spec = `${name}@${range}`;
  if (!rangeMatches.has(spec)) {
    let versions = null;
    if (!registryDown && PACKAGE_NAME.test(name) && /^[\w.*^~<>=|\s-]*$/.test(range)) {
      const result = spawnSync("npm", ["view", spec, "version", "--json"],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      let parsed = null;
      try {
        parsed = JSON.parse(result.stdout || "null");
      } catch {
        // not JSON: no answer on stdout
      }
      if (typeof parsed === "string") { versions = [parsed]; }
      if (Array.isArray(parsed)) { versions = parsed; }
      const stderr = result.stderr ?? "";
      const e404 = parsed?.error?.code === "E404" || (result.status !== 0 && /^npm error code E404$/m.test(stderr));
      const noMatch = parsed?.error?.code === "E404"
        ? /^No match found for version/.test(parsed.error.summary ?? "")
        : e404 && /^npm error 404 No match found for version/m.test(stderr);
      if (noMatch) { versions = []; }
      if (versions === null) {
        registryDown ||= !e404;
        if (!rangeWarningShown) {
          rangeWarningShown = true;
          console.log(`::warning::npm view ${spec} gave no answer (${result.error?.code ?? `exit ${result.status}`}).`
            + " A dependent whose range npm cannot check is named under \"Held by\" as unverified, and is not moved."
            + (registryDown ? " The registry is taken as unreachable for the rest of this run." : ""));
        }
      }
    }
    rangeMatches.set(spec, versions);
  }
  const versions = rangeMatches.get(spec);
  return versions === null ? null : versions.includes(version);
}

// The lockfile key `name` resolves to from the package at `fromKey`, the way
// Node looks it up: `<dir>/node_modules/<name>` for `fromKey` and every parent
// directory up to the root, skipping a directory that is itself named
// node_modules. Every parent, not just each enclosing node_modules: a
// workspace nested in another resolves through its parent's node_modules
// first. A workspace outside the project root (../shared/lib) never walks back
// down into it, so its walk stops short of the root's node_modules.
function resolveKey (packages, fromKey, name) {
  const parts = fromKey ? fromKey.split("/") : [];
  const outside = parts.findIndex((part) => part !== "..");
  const floor = outside === -1 ? parts.length : outside;
  for (let depth = parts.length; depth >= floor; depth--) {
    if (depth > 0 && parts[depth - 1] === "node_modules") { continue; }
    const dir = parts.slice(0, depth).join("/");
    const candidate = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
    if (packages[candidate]) { return candidate; }
  }
  return null;
}

// What holds the root copy of `name` below `wanted`: every lockfile entry
// that resolves to that copy and declares a range for it that `wanted` does
// not satisfy, or that npm cannot check (`known: false`). `where` says what
// kind of entry it is - `root` for a root dependency's own copy, `nested` for
// any other copy, `workspace` for a workspace's manifest. Only the root
// project's entry is skipped: its ranges are package.json's, which `wanted`
// was computed from. A workspace's devDependencies count too - npm installs
// them, hoisted like the rest - while an installed package's never are.
//
// The name is the installed one, from the key: on a node_modules entry the
// lockfile records `name` only for an alias, and there it is the REAL package,
// while `npm update` takes the name it is installed under. A workspace's key
// is a path, so its own `name` is the one to show. The same goes for the held
// package: if it is an alias, the registry is asked about the real package.
function blockersOf (packages, name, wanted) {
  const target = `node_modules/${name}`;
  if (!packages[target]) { return []; }
  const realName = packages[target].name ?? name;
  const blockers = [];
  for (const [key, entry] of Object.entries(packages)) {
    if (key === "" || entry.link) { continue; }
    const workspace = !key.includes("node_modules/");
    const fields = (workspace
      ? ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
      : ["dependencies", "optionalDependencies", "peerDependencies"]).filter((field) => entry[field]?.[name] !== undefined);
    if (fields.length === 0 || resolveKey(packages, key, name) !== target) { continue; }
    for (const field of fields) {
      const range = entry[field][name];
      const admits = rangeAdmits(realName, range, wanted);
      if (admits) { continue; }
      const blocker = workspace ? (entry.name ?? key) : key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
      const where = workspace ? "workspace" : key === `node_modules/${blocker}` ? "root" : "nested";
      const seen = blockers.find((b) => b.name === blocker && b.range === range);
      if (!seen) {
        blockers.push({ name: blocker, range, where, known: admits === false });
      } else if (where === "root") {
        seen.where = "root";
      }
    }
  }
  return blockers;
}

// For the report: who holds it, and whether npm confirmed that.
function heldBy (blockers) {
  return blockers.map(({ name, range, known }) => (known ? { name, range } : { name, range, unverified: true }));
}

// Is `name` a direct dependency: declared by the root package.json, or by a
// workspace's (its lockfile entry records that workspace's package.json)?
// peerDependencies included: npm installs a manifest's peers, and `npm ls`
// treats them as declared.
const DECLARING_FIELDS = ["optionalDependencies", "dependencies", "devDependencies", "peerDependencies"];
function declaredDirectly (packages, name) {
  return Object.entries(packages)
    .filter(([key]) => !key.includes("node_modules/"))
    .some(([key, entry]) => DECLARING_FIELDS.some((field) => (key === "" ? packageJson : entry)[field]?.[name] !== undefined));
}

// One all-or-nothing pass (see 2b above). `restoreDeclarations` puts back
// every tracked package.json and the lockfile's non-node_modules entries - the
// root and its workspaces, which record package.json's ranges - in the
// lockfile's own indentation, then lets a plain `npm install` re-derive what
// those entries imply (the dev/optional flags), before anything is judged.
// `verify`, given the resulting lockfile's packages, returns what is wrong
// with the result (undo the pass) or null - asked only once npm succeeded and
// the range contract held.
// `lastPassProblem` is that reason (or npm's exit, or the contract broken)
// for the pass just run, null when it stood.
let lastPassProblem = null;
function attemptPass (label, command, { restoreDeclarations = false, verify = null } = {}) {
  const before = Object.fromEntries(
    ["package-lock.json", ...MANIFEST_PATHS].map((file) => [file, readFileSync(file, "utf8")])
  );
  console.log(`${label}: ${command.join(" ")}`);
  let result = runWithOutput(command);
  let problem = null;
  // Anything that throws while the result is spliced or judged (a lockfile
  // that does not parse, an `npm ls` with no usable JSON, `verify`) becomes
  // the pass's problem, and is undone like a failed npm run: the pass is an
  // improvement, so it must never take the run down with it.
  try {
    // Only after a success: a failed pass is undone below, every file put back
    // as it was, so there is nothing to splice - and a lockfile npm left behind
    // mid-failure need not even parse.
    if (restoreDeclarations && result.status === 0) {
      for (const file of MANIFEST_PATHS) { writeFileSync(file, before[file]); }
      const original = lockPackages(before["package-lock.json"]);
      const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
      for (const key of Object.keys(lock.packages || {})) {
        if (!key.includes("node_modules/") && !(key in original)) { delete lock.packages[key]; }
      }
      for (const [key, entry] of Object.entries(original)) {
        if (!key.includes("node_modules/")) { lock.packages[key] = entry; }
      }
      const indent = /\n([ \t]+)"/.exec(before["package-lock.json"])?.[1] ?? 2;
      writeFileSync("package-lock.json", JSON.stringify(lock, null, indent) + "\n");
      console.log("Re-deriving the lockfile from the restored declarations: npm install --ignore-scripts");
      result = runWithOutput(["npm", "install", "--ignore-scripts"]);
    }
    if (result.status !== 0) {
      problem = `npm exited ${result.status}`;
    } else {
      const changed = MANIFEST_PATHS.filter((file) => readFileSync(file, "utf8") !== before[file]);
      const violations = changed.length > 0 ? [] : newOutOfRangeDirectDeps(directDeps());
      if (changed.length > 0) { problem = `it modified ${changed.join(", ")}`; }
      if (violations.length > 0) {
        problem = `it resolved ${violations.map((v) => `${v.name} to ${v.resolved}, outside the declared ${v.invalid}`).join("; ")}`;
      }
      if (!problem && verify) {
        problem = verify(lockPackages(readFileSync("package-lock.json", "utf8")));
      }
    }
  } catch (error) {
    problem = `it could not be checked: ${error.message}`;
  }
  lastPassProblem = problem;
  if (!problem) { return true; }
  for (const [file, contents] of Object.entries(before)) { writeFileSync(file, contents); }
  try {
    run("npm ci --ignore-scripts");
  } catch (error) {
    throw new Error(`${label} was undone (${problem}), but npm ci could not re-sync node_modules afterwards. Nothing was committed.`, { cause: error });
  }
  console.log(`::warning::${label} was undone (${problem}); its packages are reported as held back.`);
  return false;
}

// Did the packages moved together land together (PERF-4830)? `pair` is
// [{ name, wanted }]. Each root copy - the one the plan named - must now be at
// its wanted version, and every copy of a member at its wanted version, root
// or nested, must resolve each partner (Node's lookup, resolveKey) to the
// partner's wanted version. Not necessarily beside it: a copy nested under
// another package finds the hoisted partner the way Node would, and that is
// fine. pewpew #438's `npm install -w controller` broke exactly this: vitest
// hoisted to node_modules/vitest, @vitest/coverage-v8 nested in
// controller/node_modules, and the root vitest found only the old root
// @vitest/coverage-v8. An older copy of a member that some other
// package still needs is left alone: it is not what this pass installed.
// Neither is a copy at the wanted version whose lookup is just what it was in
// `baseline` (the lockfile as `npm ci` left it, before `npm update`): the same copy finding
// the same partner copy at the same version was there before, so a mismatch in
// it is not this run's doing, and undoing the pass every month would not fix
// it. Returns what is wrong, or null.
function splitPair (packages, pair, baseline) {
  const problems = [];
  for (const { name, wanted } of pair) {
    const rootVersion = packages[`node_modules/${name}`]?.version;
    if (rootVersion !== wanted) {
      problems.push(`node_modules/${name} is ${rootVersion ?? "missing"}, not ${wanted}`);
    }
  }
  for (const { name, wanted } of pair) {
    for (const [key, version] of lockCopies(packages, name)) {
      if (version !== wanted) { continue; }
      for (const partner of pair.filter((p) => p.name !== name)) {
        const found = resolveKey(packages, key, partner.name);
        const foundBefore = resolveKey(baseline, key, partner.name);
        const unchanged = baseline[key]?.version === version && found === foundBefore
          && (!found || baseline[found]?.version === packages[found].version);
        if (unchanged) { continue; }
        if (!found || packages[found].version !== partner.wanted) {
          problems.push(`${key} finds ${partner.name} ${found ? `${packages[found].version} at ${found}` : "nowhere"},`
            + ` not ${partner.wanted}`);
        }
      }
    }
  }
  return problems.length > 0 ? `it split the packages that pin each other: ${problems.join("; ")}` : null;
}

// Indirect dependencies a pass moved, credited with the pinned packages that
// actually moved. Kept apart from the tally, which only knows planned names.
const indirectMoved = [];
// Held name -> why the pass that installed it with its pinning partner was
// undone, so the PR body says the pair was tried, not only who pins it.
const undoneTogether = new Map();
const notTriedTogether = new Map();
// The pairs whose pass stood, and the lockfile they were judged against:
// `npm audit fix` re-resolves the whole tree too, so step 3 checks them again.
const pairsStood = [];
let pairBaseline = null;
if (!DRY_RUN && heldByRange.length > 0) {
  const lockHeld = lockPackages(readFileSync("package-lock.json", "utf8"));
  const planned = new Set(updatable.map(([name]) => name));
  const heldNames = new Set(heldByRange.filter((h) => atRootCopy.has(h.name)).map((h) => h.name));
  const blockers = new Map(heldByRange.map((h) => [h.name, atRootCopy.has(h.name) ? blockersOf(lockHeld, h.name, h.wanted) : []]));
  const indirectPins = new Map(); // indirect dependent -> the held names it pins
  const pinEachOther = new Map(); // held name -> the held names it pins both ways
  for (const h of heldByRange.filter((held) => heldNames.has(held.name))) {
    for (const blocker of blockers.get(h.name).filter((b) => b.known)) {
      if (blocker.where === "root" && heldNames.has(blocker.name)) {
        // Only when the pin runs both ways: a one-way pin by a package that
        // is itself held by something else is not resolved by installing both.
        if (blockers.get(blocker.name).some((b) => b.known && b.name === h.name)) {
          pinEachOther.set(h.name, (pinEachOther.get(h.name) ?? new Set()).add(blocker.name));
          pinEachOther.set(blocker.name, (pinEachOther.get(blocker.name) ?? new Set()).add(h.name));
        }
      } else if (blocker.where !== "workspace" && !planned.has(blocker.name) && PACKAGE_NAME.test(blocker.name)
        && (blocker.where === "nested" || !declaredDirectly(lockHeld, blocker.name))) {
        indirectPins.set(blocker.name, (indirectPins.get(blocker.name) ?? new Set()).add(h.name));
      }
    }
  }
  // The retry is for an indirect pin, or for a held package nothing in the
  // lockfile explains - the one-run-is-not-enough case. One held only by a
  // direct dependency at its range's version, or by its pinning partner (the
  // install below), would just cost a full reify for nothing. So would one
  // whose holders npm could not check: those are explained, just unverified,
  // and when that is because the registry is down, a retry would only fail and
  // leave its undo's `npm ci` to fail the run too.
  let retried = false;
  if (indirectPins.size > 0 || [...heldNames].some((name) => blockers.get(name).length === 0)) {
    retried = attemptPass(indirectPins.size > 0 ? "Moving the indirect dependencies that pin them" : "Running npm update again for them",
      ["npm", "update", "--ignore-scripts", ...new Set([...indirectPins.keys(), ...heldNames])]);
    ({ moved, held: heldByRange } = tallyMoves());
  }
  // Exact wanted versions, at the root - see 2b above for why not ranges or -w.
  // `wanted` is what the declared range resolves to, so it is the version the
  // put-back declarations already admit. Not an alias (the lockfile entry
  // records the real package's `name`): `npm install <alias>@<version>` would
  // install the registry package called <alias> instead. A transitive alias is
  // never planned, since `npm outdated` reports only declared names.
  const together = heldByRange.filter((h) => pinEachOther.has(h.name) && PACKAGE_NAME.test(h.name) && /^[\w.+-]+$/.test(h.wanted)
    && lockHeld[`node_modules/${h.name}`]?.name === undefined);
  // One pass per group that pins each other (the connected components of the
  // mutual pins), so two unrelated pairs are neither installed nor judged as
  // one: a failure in one pair must not undo the other.
  const groups = [];
  const grouped = new Set();
  for (const start of together) {
    if (grouped.has(start.name)) { continue; }
    const group = [];
    const queue = [start.name];
    grouped.add(start.name);
    while (queue.length > 0) {
      const name = queue.shift();
      group.push(together.find((h) => h.name === name));
      for (const partner of pinEachOther.get(name) ?? []) {
        if (!grouped.has(partner) && together.some((h) => h.name === partner)) {
          grouped.add(partner);
          queue.push(partner);
        }
      }
    }
    groups.push(group);
  }
  // A group of one is a package whose partner left `together` - moved by the
  // retry above, an alias, or a wanted version npm cannot be handed. Installing
  // it alone cannot free a pin that runs both ways, so it is not tried; it
  // stays held, and the log and its PR body row say why.
  for (const [lone] of groups.filter((g) => g.length === 1)) {
    const partners = [...pinEachOther.get(lone.name)].join(", ");
    console.log(`::warning::${lone.name} pins each other with ${partners},`
      + " which cannot be installed with it (moved already, an alias, or an unusable version), so it is not moved on its own.");
    notTriedTogether.set(lone.name, `its partner ${partners} could not be installed with it (moved already, an alias, or an unusable version)`);
  }
  // Every pass re-resolves the whole tree, so each one also re-checks the
  // pairs that stood before it: a later group's install may not split them.
  // Judged against the lockfile from before `npm update`, not the current one,
  // so a split that the update or the retry above created is this run's doing
  // too, and is not excused as one that was already there.
  const baseline = lockPackages(lockBeforeUpdate);
  pairBaseline = baseline;
  const stood = pairsStood;
  for (const group of groups.filter((g) => g.length > 1)) {
    const pair = group.map(({ name, wanted }) => ({ name, wanted }));
    attemptPass("Moving the packages that pin each other together",
      ["npm", "install", "--ignore-scripts", ...group.map((h) => `${h.name}@${h.wanted}`)],
      {
        restoreDeclarations: true,
        verify: (packages) => [pair, ...stood].map((p) => splitPair(packages, p, baseline)).find(Boolean) ?? null
      });
    if (lastPassProblem) {
      for (const { name } of pair) { undoneTogether.set(name, lastPassProblem); }
    } else {
      stood.push(pair);
    }
  }
  if (groups.length > 0) {
    ({ moved, held: heldByRange } = tallyMoves());
  }
  // An indirect dependency is listed only when the pass that named it stood.
  // Its credit (`unblocks`) is worked out at the end, from what the PR ships.
  if (retried) {
    const before = lockPackages(lockBeforeUpdate);
    const now = lockPackages(readFileSync("package-lock.json", "utf8"));
    for (const [name, pinned] of [...indirectPins].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (moved.some((u) => u.name === name)) { continue; }
      if (lockMove(before, now, name)) { indirectMoved.push({ name, pinned: [...pinned] }); }
    }
  }
  if (heldByRange.length > 0) {
    const now = lockPackages(readFileSync("package-lock.json", "utf8"));
    console.log(`Still held back by a dependent's range (${heldByRange.length}):`);
    for (const h of heldByRange) {
      const by = (atRootCopy.has(h.name) ? blockersOf(now, h.name, h.wanted) : [])
        .map((b) => `${b.name} (${b.range}${b.known ? "" : ", unverified"})`).join(", ");
      console.log(`  ${h.name}: stays ${h.current}, held by ${by || "no dependent found in the lockfile"}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Transitives: `npm audit fix` (no --force) for the vulnerable transitives
//    `npm outdated` cannot see - but the declared range still wins.

let auditFixHeldBack = null;
if (!DRY_RUN) {
  const beforeAuditFix = Object.fromEntries(["package-lock.json", ...MANIFEST_PATHS].map((file) => [file, readFileSync(file, "utf8")]));
  const auditFix = runWithOutput("npm audit fix --ignore-scripts");
  if (auditFix.status !== 0) {
    // Exit 1 is npm's documented "unresolved vulnerabilities remain" - expected
    // and reported below - but only when npm printed no `npm error` line. A real
    // failure (a fatal ERESOLVE, an E404, an unreachable registry) always does.
    // Don't match ERESOLVE on its own: `npm warn ERESOLVE overriding peer
    // dependency` is routine and fails nothing. Same rule as perfqa-update's
    // auditFixFailed (PERF-4615, PERF-4728), minus its Artifactory cases.
    const output = `${auditFix.stdout}\n${auditFix.stderr}`;
    if (auditFix.status !== 1 || /^npm error /m.test(output)) {
      const reason = auditFix.cause ?? /^npm error code (\S+)/m.exec(output)?.[1];
      throw new Error(`npm audit fix failed with exit ${auditFix.status}${reason ? ` (${reason})` : ""}, so the lockfile may be half-moved. Nothing was committed.`);
    }
    try { auditVulnerabilityCounts(); } catch {
      throw new Error("npm audit fix failed with exit 1 and npm audit could not produce a follow-up report. Nothing was committed.");
    }
  }
  const changedManifests = MANIFEST_PATHS.filter((file) => readFileSync(file, "utf8") !== beforeAuditFix[file]);
  const violations = newOutOfRangeDirectDeps(directDeps());
  // The pairs 2b moved together must still find each other: audit fix
  // re-places what it re-resolves, inside the declared ranges, which the
  // range check above cannot see (PERF-4830).
  const afterAuditFix = pairsStood.length > 0 ? lockPackages(readFileSync("package-lock.json", "utf8")) : null;
  const splits = pairsStood.map((pair) => splitPair(afterAuditFix, pair, pairBaseline)).filter(Boolean);
  if (changedManifests.length > 0 || violations.length > 0 || splits.length > 0) {
    for (const [file, contents] of Object.entries(beforeAuditFix)) { writeFileSync(file, contents); }
    run("npm ci --ignore-scripts");
    auditFixHeldBack = { manifestChanged: changedManifests.length > 0, changedManifests, violations, splits };
    console.log(`npm audit fix reverted: ${splits.length > 0 && changedManifests.length === 0 && violations.length === 0
      ? "it split packages that pin each other" : "it went outside what the declared ranges allow"}.`);
    for (const file of changedManifests) { console.log(`  - it modified ${file}`); }
    for (const { name, resolved, invalid } of violations) { console.log(`  - ${name}: resolved ${resolved}, but package.json declares ${invalid}`); }
    for (const split of splits) { console.log(`  - ${split}`); }
  }
  assertManifestUnchanged("npm audit fix");
} else {
  console.log("[dry-run] Would also run: npm audit fix --ignore-scripts");
}

// ---------------------------------------------------------------------------
// 4. Survey: everything a range holds back - this is the agent's worklist.

const afterwards = DRY_RUN ? snapshot : npmOutdated();
const outOfRange = Object.entries(afterwards)
  .filter(([, info]) => info.latest && info.wanted && info.latest !== info.wanted)
  .map(([name, info]) => ({
    name,
    type: dependencyType(name),
    current: info.current ?? null,
    wanted: info.wanted,
    latest: info.latest,
    crossesMajor: majorOf(info.latest) !== majorOf(info.wanted),
    held: config.holdMajors[name] ?? null
  }))
  .sort((a, b) => a.name.localeCompare(b.name));
const agentCandidates = outOfRange.filter((o) => !o.held);
const auditAfter = DRY_RUN ? auditBefore : auditVulnerabilityCounts();
const hasChanges = DRY_RUN ? updatable.length > 0 : lockfileChanged();

// What actually moved, read from the lockfile after the update, 2b and audit
// fix - not what the snapshot said would - so the table is what this PR
// ships: `npm audit fix` can still move a planned package (within the same
// ranges), and one it moves is no longer held. An indirect row takes its
// versions from the final lockfile, and is credited only with the pinned
// packages that moved by then, so it never claims one listed as held below;
// one audit fix put back where it started drops out. "Held by" is read from
// the final lockfile too, since audit fix can move the blocker as well - and
// left empty for a nested copy (see atRootCopy).
({ moved, held: heldByRange } = tallyMoves());
if (lockBeforeUpdate) {
  const before = lockPackages(lockBeforeUpdate);
  const finalLock = lockPackages(readFileSync("package-lock.json", "utf8"));
  const movedNames = new Set(moved.map((u) => u.name));
  for (const { name, pinned } of indirectMoved) {
    const move = lockMove(before, finalLock, name);
    if (move) {
      moved.push({ name, from: move.from ?? "added", to: move.to, type: "indirect", unblocks: pinned.filter((p) => movedNames.has(p)).sort() });
    }
  }
  for (const h of heldByRange) {
    h.blockedBy = atRootCopy.has(h.name) ? heldBy(blockersOf(finalLock, h.name, h.wanted)) : [];
    if (undoneTogether.has(h.name)) { h.undone = undoneTogether.get(h.name); }
    if (notTriedTogether.has(h.name)) { h.notTried = notTriedTogether.get(h.name); }
  }
}
const updated = moved;

const report = {
  schema: 2,
  project: PROJECT,
  slug: SLUG,
  hasChanges,
  validate: VALIDATE,
  updated,
  heldByRange,
  outOfRange,
  agentCandidates: agentCandidates.length,
  audit: { before: auditBefore, after: auditAfter },
  auditFixHeldBack
};
writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2) + "\n");

// ---------------------------------------------------------------------------
// 5. PR body fragment for this project. The workflow concatenates one per
//    project under a project heading, then publish appends validation.

// A cell's text must not be able to end its row: GFM reads `\|` as a literal
// pipe, inside a code span too, and a line break would end the row outright.
// A range in "Held by" can carry `||`.
function tableCell (value) {
  return String(value).replaceAll("|", "\\|").replace(/\r?\n/g, "<br>");
}

function markdownTable (headers, rows) {
  return [
    `| ${headers.map(tableCell).join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(tableCell).join(" | ")} |`)
  ].join("\n");
}

// An indirect dependency is in the table because moving it is what let the
// planned packages it pinned move (2b), so the row says which.
function updateType (u) {
  if (u.type !== "indirect") { return u.type; }
  return u.unblocks.length > 0 ? `indirect, for ${u.unblocks.map((n) => `\`${n}\``).join(", ")}` : "indirect";
}

function formatVulnerabilities (counts) {
  const severities = ["critical", "high", "moderate", "low", "info"];
  const total = counts.total || 0;
  if (total === 0) { return "none"; }
  return `${total} (${severities.map((s) => `${counts[s] || 0} ${s}`).join(", ")})`;
}

const sections = [];

sections.push(`#### In-range updates (${updated.length})

${updated.length > 0
    ? markdownTable(["Package", "From", "To", "Type"], report.updated.map((u) => [`\`${u.name}\``, u.from, u.to, updateType(u)]))
    : heldByRange.length > 0
      ? "None of the planned updates moved - see **Held back by a dependent's range** below."
        + (hasChanges ? " The lockfile changes here are transitive: npm re-resolving them, or `npm audit fix` (see **Security audit** below)." : "")
      : hasChanges
        ? "No direct dependency was updatable in range; the lockfile change here came from `npm audit fix` - see **Security audit** below."
        : "Nothing was updatable within the declared ranges."}`);

if (heldByRange.length > 0) {
  sections.push(`#### Held back by a dependent's range (${heldByRange.length})

\`npm outdated\` said these could move within the declared ranges, but another package's own range or peer requirement (an exact pin, a \`~\` range) holds them back - the one named under "Held by". Pins this run could move - an indirect dependency's, or packages pinning each other - were moved above; these could not. "Stays at" is what this PR ships. They get there once that dependent allows it - usually its own next release. A row whose "Held by" also says the move together was undone pins each other with its partner, and installing both at once did not produce a usable tree, for the reason given; one that says it was not tried pins each other with a partner that could not be installed alongside it, so it was not moved on its own.

${markdownTable(["Package", "Stays at", "Its range allows", "Type", "Held by"], heldByRange.map((h) => [`\`${h.name}\``, h.current, h.wanted, h.type,
    [(h.blockedBy ?? []).map((b) => `\`${b.name}\` (\`${b.range}\`${b.unverified ? ", unverified" : ""})`).join(", "),
      ...(h.undone ? [`moving them together was undone: ${h.undone}`] : []),
      ...(h.notTried ? [`moving them together was not tried: ${h.notTried}`] : [])].filter(Boolean).join("; ") || "-"]))}`);
}

if (auditFixHeldBack) {
  const reasons = [
    ...(auditFixHeldBack.changedManifests || []).map((file) => `it modified \`${file}\``),
    ...auditFixHeldBack.violations.map(({ name, resolved, invalid }) => `it resolved \`${name}\` to ${resolved}, but \`package.json\` declares ${invalid}`),
    ...(auditFixHeldBack.splits || [])
  ];
  sections.push(`#### Held back - \`npm audit fix\` was reverted

\`npm audit fix\` found a remediation but could not apply it within the declared ranges${(auditFixHeldBack.splits || []).length > 0
    ? ", or without splitting packages moved together above," : ""} so it was reverted in full:

${reasons.map((reason) => `- ${reason}`).join("\n")}

The remaining vulnerabilities are under **Security audit**. Closing them needs a range change, which is the repair agent's to attempt if the package is not on the hold list.`);
}

if (outOfRange.length > 0) {
  sections.push(`#### Out-of-range versions available (${outOfRange.length}; ${agentCandidates.length} for the agent to attempt)

Newer versions the declared ranges do not admit. **Rows not marked held are the repair agent's worklist**: for each it bumps the range, re-resolves, makes the code changes the new version needs, and validates - one at a time, reverting any it cannot make green. Held rows are deliberate (\`holdMajors\` in \`.github/dependency-update.json\`) and are never attempted.

${markdownTable(["Package", "Type", "Range allows", "Latest", "Major?", "Held"],
    outOfRange.map((o) => [`\`${o.name}\``, o.type, o.wanted, o.latest, o.crossesMajor ? "yes" : "no", o.held ? `**held** - ${o.held}` : ""]))}`);
}

if ((auditBefore.total || 0) > 0 || (auditAfter.total || 0) > 0) {
  sections.push(`#### Security audit

\`npm audit fix\` (no \`--force\`, so it stays within existing ranges) ran alongside the updates above.

- Vulnerabilities before: ${formatVulnerabilities(auditBefore)}
- Vulnerabilities after: ${formatVulnerabilities(auditAfter)}${(auditAfter.total || 0) > 0
    ? "\n\nRemaining vulnerabilities need a range change; if that package is on the agent's worklist above it will be attempted, otherwise it is left for a human."
    : ""}`);
}

writeFileSync(PR_BODY_FILE, sections.join("\n\n") + "\n");

console.log(`\n${PROJECT}: hasChanges=${hasChanges} updated=${updated.length} outOfRange=${outOfRange.length} agentCandidates=${agentCandidates.length}`);
console.log(`PR body fragment: ${PR_BODY_FILE}`);
console.log(`Report: ${REPORT_FILE}`);
