// Unit tests for the decisions in .github/scripts/dep-bisect.mjs (PERF-4677).
//
// dep-bisect.test.sh drives the whole CLI against a real git repo with npm
// stubbed, which is still the right test for the git/npm boundary. These test
// the functions behind it directly: the install-failure classifier, the lock
// delta, split/prune/queue, how each trial outcome settles the ledger, and the
// invariants - cases that would each need a hand-built npm transcript and a
// fixture repo end to end.
//
//   node --test .github/tests/dep-bisect.test.mjs
//
// node:test is built into Node, so this adds no dependency.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import process from "node:process";
import {
  auditFixFailed, buildReport, classifyInstallFailure, couplingGroups, curationBlockedNames, curationTarballNames,
  deltaNames, dependencyNames, dirtyPathsFromPorcelain, heldBackEntry, hold, holdAcceptedAtFinalize, holdQueued, holdStranded, isCurationBlock, isTerminal,
  lockDelta, logExcerpt, newLedger, newRangeViolations, oneWayNeeds, parseArgs, pruneSubset, queuePush, queueUnit, registerIfOneUnit, registerUnit, expandToUnits,
  rangeViolationsFromLs, recomputeFlags, RepairError, resolutionCandidates, resolveIn, retryNotIsolatable, revertTerminalEntries, satisfies, settleAuditFailure, settleFail, settleManifestViolation,
  workspaceGlob,
  settlePass, settleRepairFailure, settleTimeout, settleUpdateFailure, splitIntoTwo, unaccountedNames, uniqueSorted
} from "../scripts/dep-bisect.mjs";

const TARBALL_403 = "npm error 403 403 Forbidden - GET https://familysearch.jfrog.io/artifactory/api/npm/fs-npm-prod-virtual";
const NOTICE = (name, version) => `npm notice package ${name}:${version} download was blocked by jfrog packages curation service due to the following policies violated {critical-CVE}.`;
const padding = (kb) => Array.from({ length: Math.ceil(kb * 1024 / 60) }, () => "npm notice audit remediation detail line padding padding").join("\n");

function copy (name, from, to) {
  return { path: `node_modules/${name}`, from, to };
}

function entry (name, from, to) {
  return { path: `node_modules/${name}`, name, from, to };
}

function lock (packages) {
  return { name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" }, ...packages } };
}

function installed (version, extra = {}) {
  return { version, resolved: `https://registry/x/-/x-${version}.tgz`, ...extra };
}

// What npm ci reports as "Missing: <name> from lock file": a dependency some
// entry declares that resolves to no key at all.
function missingDependencies (parsed) {
  const missing = [];
  for (const [key, value] of Object.entries(parsed.packages)) {
    for (const name of dependencyNames(key, value)) {
      if (resolveIn(parsed.packages, key, name) === null) { missing.push(`${key} -> ${name}`); }
    }
  }
  return missing;
}

describe("resolutionCandidates", () => {
  it("looks nearest first, out to the root's node_modules", () => {
    assert.deepEqual(resolutionCandidates("node_modules/a/node_modules/@s/b", "c"),
      ["node_modules/a/node_modules/@s/b/node_modules/c", "node_modules/a/node_modules/c", "node_modules/c"]);
  });

  it("falls back from a workspace to the root", () => {
    assert.deepEqual(resolutionCandidates("packages/web", "c"), ["packages/web/node_modules/c", "node_modules/c"]);
    assert.deepEqual(resolutionCandidates("", "@s/c"), ["node_modules/@s/c"]);
  });

  it("looks in an enclosing workspace, as npm does, but never in a plain directory above one", () => {
    const packages = { "packages/a": { name: "a" }, "packages/a/node_modules/c": {}, "tools/node_modules/c": {}, "node_modules/c": {} };
    assert.deepEqual(resolutionCandidates("packages/a/app/node_modules/@s/b", "c", packages),
      ["packages/a/app/node_modules/@s/b/node_modules/c", "packages/a/app/node_modules/c", "packages/a/node_modules/c", "node_modules/c"]);
    assert.equal(resolveIn(packages, "packages/a/app", "c"), "packages/a/node_modules/c");
    assert.equal(resolveIn(packages, "tools/web", "c"), "node_modules/c");
  });
});

describe("recomputeFlags", () => {
  const flagsOf = (parsed) => Object.fromEntries(Object.entries(parsed.packages).filter(([key]) => key !== "")
    .map(([key, value]) => [key, ["dev", "devOptional", "optional", "peer"].filter((flag) => value[flag]).join("+") || "prod"]));

  it("flags what npm would: dev-only, optional-only, reached both ways, and peer-only", () => {
    const parsed = lock({
      "": { name: "fixture", dependencies: { app: "*", both: "*" }, optionalDependencies: { opt: "*" }, devDependencies: { tool: "*", both: "*" } },
      "node_modules/app": installed("1.0.0", { dependencies: { shared: "*" }, peerDependencies: { host: "*" } }),
      "node_modules/both": installed("1.0.0"),
      "node_modules/opt": installed("1.0.0", { dependencies: { deep: "*" } }),
      "node_modules/tool": installed("1.0.0", { dependencies: { deep: "*", shared: "*" } }),
      "node_modules/shared": installed("1.0.0"),
      "node_modules/deep": installed("1.0.0"),
      "node_modules/host": installed("1.0.0")
    });
    recomputeFlags(parsed);
    assert.deepEqual(flagsOf(parsed), {
      "node_modules/app": "prod",
      // In dependencies and devDependencies both: the dev edge is the one npm keeps.
      "node_modules/both": "dev",
      "node_modules/opt": "optional",
      "node_modules/tool": "dev",
      "node_modules/shared": "prod",
      "node_modules/deep": "devOptional",
      "node_modules/host": "peer"
    });
  });

  it("starts from the workspaces too, and flags a link target outside the project", () => {
    const parsed = lock({
      "": { name: "fixture", workspaces: ["packages/*"], devDependencies: { lib: "file:.." } },
      "packages/web": { name: "web", dependencies: { a: "*" } },
      "node_modules/web": { resolved: "packages/web", link: true },
      "node_modules/lib": { resolved: "..", link: true },
      "..": { name: "lib", version: "1.0.0", dependencies: { a: "*" } },
      "node_modules/a": installed("1.0.0", { dev: true })
    });
    assert.deepEqual(recomputeFlags(parsed), ["..", "node_modules/a"]);
    assert.equal(parsed.packages[".."].dev, true);
    assert.equal(parsed.packages["node_modules/a"].dev, undefined);
    assert.equal(parsed.packages["packages/web"].dev, undefined);
  });

  it("starts from a workspace a ** glob matches with no directory in between (Copilot on #23)", () => {
    // web's production dependency is also a root devDependency; missing the
    // workspace left only the dev edge, and the repaired copy came out dev.
    const parsed = lock({
      "": { name: "fixture", workspaces: ["packages/**/web"], devDependencies: { shared: "*" } },
      "packages/web": { name: "web", dependencies: { shared: "*" } },
      "node_modules/web": { resolved: "packages/web", link: true },
      "node_modules/shared": installed("1.0.0")
    });
    assert.deepEqual(recomputeFlags(parsed, new Set(["node_modules/shared"])), []);
    assert.equal(parsed.packages["node_modules/shared"].dev, undefined);
  });

  it("leaves an extraneous entry and one nothing reaches as they are", () => {
    const parsed = lock({
      "": { name: "fixture" },
      "node_modules/gone": installed("1.0.0", { extraneous: true }),
      "node_modules/stray": installed("1.0.0", { dev: true })
    });
    assert.deepEqual(recomputeFlags(parsed), []);
  });

  it("outside what the repair wrote, never changes a flag so that npm would install less", () => {
    const parsed = lock({
      "": { name: "fixture", dependencies: { app: "*" }, devDependencies: { tool: "*" } },
      "node_modules/app": installed("1.0.0", { dependencies: { needed: "*" } }),
      "node_modules/tool": installed("1.0.0", { dev: true, dependencies: { stale: "*", copied: "*" } }),
      "node_modules/needed": installed("1.0.0", { dev: true }),
      "node_modules/stale": installed("1.0.0", { devOptional: true }),
      "node_modules/copied": installed("1.0.0")
    });
    assert.deepEqual(recomputeFlags(parsed, new Set(["node_modules/copied"])), ["node_modules/copied", "node_modules/needed"]);
    assert.deepEqual(flagsOf(parsed), {
      "node_modules/app": "prod", "node_modules/tool": "dev", "node_modules/needed": "prod",
      "node_modules/stale": "devOptional", "node_modules/copied": "dev"
    });
  });

  it("writes a flag where npm does, and edits a copy, never the shared entry", () => {
    const shared = { version: "1.0.0", resolved: "r", integrity: "i", license: "MIT", dependencies: {}, engines: {} };
    const parsed = lock({ "": { name: "fixture", devDependencies: { a: "*" } }, "node_modules/a": shared });
    recomputeFlags(parsed);
    assert.deepEqual(Object.keys(parsed.packages["node_modules/a"]), ["version", "resolved", "integrity", "dev", "license", "dependencies", "engines"]);
    assert.equal(shared.dev, undefined);
  });
});

describe("workspaceGlob", () => {
  it("lets a ** segment match no directories as well as several", () => {
    const matches = (glob, key) => workspaceGlob(glob).test(key);
    assert.equal(matches("packages/**/web", "packages/web"), true);
    assert.equal(matches("packages/**/web", "packages/apps/ui/web"), true);
    assert.equal(matches("**/web", "web"), true);
    assert.equal(matches("**/web", "apps/web"), true);
    assert.equal(matches("packages/**", "packages/a/b"), true);
    assert.equal(matches("./packages/*/", "packages/web"), true);
    assert.equal(matches("packages/*", "packages/a/b"), false);
    assert.equal(matches("packages/**/web", "packages/webx"), false);
    assert.equal(matches("pkg.v1/*", "pkgxv1/a"), false);
  });
});

describe("importing the module", () => {
  it("does not run the bisect", () => {
    // main() would have set an exit status (2: no --validate) had it run here.
    assert.equal(process.exitCode, undefined);
  });
});

describe("classifyInstallFailure", () => {
  it("reads a curation 403 tarball line as curation-403", () => {
    assert.equal(classifyInstallFailure(`npm error code E403\n${TARBALL_403}/lodash/-/lodash-9.9.9.tgz`), "curation-403");
  });

  it("reads curation's own notice line as curation-403", () => {
    assert.equal(classifyInstallFailure(NOTICE("lodash", "9.9.9")), "curation-403");
  });

  it("puts curation ahead of a fatal ERESOLVE in the same log", () => {
    assert.equal(classifyInstallFailure("npm error code ERESOLVE\nnpm error code E403"), "curation-403");
  });

  it("reads a fatal ERESOLVE as eresolve", () => {
    assert.equal(classifyInstallFailure("npm error code ERESOLVE\nnpm error ERESOLVE unable to resolve dependency tree"), "eresolve");
  });

  it("ignores npm's routine ERESOLVE warning, in any case", () => {
    assert.equal(classifyInstallFailure("npm warn ERESOLVE overriding peer dependency"), "install-error");
    assert.equal(classifyInstallFailure("npm WARN ERESOLVE overriding peer dependency"), "install-error");
    assert.equal(classifyInstallFailure("npm notice ERESOLVE something"), "install-error");
  });

  it("falls back to install-error for anything unrecognised", () => {
    assert.equal(classifyInstallFailure("npm error network ETIMEDOUT"), "install-error");
    assert.equal(classifyInstallFailure(""), "install-error");
  });

  // The shape that broke the bash classifier: an early match, then more output
  // than a pipe buffer holds.
  it("still sees an early match followed by 512 KB of output", () => {
    assert.equal(classifyInstallFailure(`${NOTICE("lodash", "9.9.9")}\n${padding(512)}`), "curation-403");
    assert.equal(classifyInstallFailure(`npm error code ERESOLVE\n${padding(512)}`), "eresolve");
  });
});

describe("isCurationBlock", () => {
  it("acts on curation's own wording", () => {
    assert.equal(isCurationBlock(NOTICE("semver", "7.5.0")), true);
    assert.equal(isCurationBlock("npm error blocked by jfrog-packages curation"), true);
  });

  it("does not act on a bare 403, which an expired token also returns", () => {
    assert.equal(isCurationBlock(`npm error code E403\n${TARBALL_403}/semver/-/semver-7.5.0.tgz`), false);
  });

  it("does not join the phrase across lines", () => {
    assert.equal(isCurationBlock("blocked by\nfoo packages curation"), false);
  });
});

describe("curation package names", () => {
  it("keeps the scope of a scoped tarball path", () => {
    assert.deepEqual(curationTarballNames(`${TARBALL_403}/@fs/zion/-/zion-2.0.0.tgz`), ["@fs/zion"]);
  });

  it("names every tarball once, sorted", () => {
    const output = [`${TARBALL_403}/semver/-/semver-7.5.0.tgz`, `${TARBALL_403}/lodash/-/lodash-4.17.21.tgz`, `${TARBALL_403}/semver/-/semver-7.5.0.tgz`].join("\n");
    assert.deepEqual(curationTarballNames(output), ["lodash", "semver"]);
  });

  it("does not match a tarball path across lines", () => {
    assert.deepEqual(curationTarballNames("/lodash/-/lodash\n-4.17.21.tgz"), []);
  });

  it("reads both the notice lines and the one tarball line for a blocked baseline", () => {
    const output = [NOTICE("semver", "7.5.0"), NOTICE("@fs/internal", "2.0.0"), `${TARBALL_403}/semver/-/semver-7.5.0.tgz`].join("\n");
    assert.deepEqual(curationBlockedNames(output), ["@fs/internal", "semver"]);
  });
});

describe("lockDelta", () => {
  it("reports a changed version", () => {
    assert.deepEqual(lockDelta(lock({ "node_modules/lodash": installed("4.17.20") }), lock({ "node_modules/lodash": installed("4.17.21") })),
      [entry("lodash", "4.17.20", "4.17.21")]);
  });

  it("reports an added entry with from:null and a removed one with to:null", () => {
    const delta = lockDelta(lock({ "node_modules/gone": installed("1.0.0") }), lock({ "node_modules/new": installed("2.0.0") }));
    assert.deepEqual(delta, [entry("gone", "1.0.0", null), entry("new", null, "2.0.0")]);
  });

  it("names a nested transitive by its last segment, keeping its path", () => {
    const key = "node_modules/left-pad/node_modules/nested-thing";
    assert.deepEqual(lockDelta(lock({ [key]: installed("1.0.0") }), lock({ [key]: installed("1.0.1") })),
      [{ path: key, name: "nested-thing", from: "1.0.0", to: "1.0.1" }]);
  });

  it("ignores workspace links, unresolved entries and keys outside node_modules", () => {
    const before = lock({ "node_modules/foo": { resolved: "packages/foo", link: true }, "packages/foo": { version: "1.0.0" } });
    const after = lock({ "node_modules/foo": { resolved: "packages/foo", link: true, version: "2.0.0" }, "packages/foo": { version: "2.0.0" }, "node_modules/bare": { version: "1.0.0" } });
    assert.deepEqual(lockDelta(before, after), []);
  });

  it("is empty for identical lockfiles and for lockfiles without packages", () => {
    const same = lock({ "node_modules/lodash": installed("4.17.20") });
    assert.deepEqual(lockDelta(same, structuredClone(same)), []);
    assert.deepEqual(lockDelta({ lockfileVersion: 1 }, { lockfileVersion: 1 }), []);
  });
});

describe("splitIntoTwo, deltaNames, logExcerpt", () => {
  it("rounds the first half down", () => {
    assert.deepEqual(splitIntoTwo(["a", "b", "c"]), [["a"], ["b", "c"]]);
    assert.deepEqual(splitIntoTwo(["a", "b"]), [["a"], ["b"]]);
    assert.deepEqual(splitIntoTwo(["a"]), [[], ["a"]]);
  });

  it("lists each delta name once in codepoint order", () => {
    assert.deepEqual(deltaNames([entry("semver", "1", "2"), entry("@fs/internal", "1", "2"), { path: "node_modules/x/node_modules/semver", name: "semver", from: "1", to: "2" }]),
      ["@fs/internal", "semver"]);
  });

  it("keeps the last 40 lines without trailing newlines", () => {
    const text = `${Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n")}\n\n`;
    const excerpt = logExcerpt(text);
    assert.equal(excerpt.split("\n").length, 40);
    assert.ok(excerpt.startsWith("line 61\n"));
    assert.ok(excerpt.endsWith("line 100"));
    assert.equal(logExcerpt(""), "");
  });
});

// A lockfile's packages from { "name@version": { dependencies, ... } }, each at
// the top of node_modules unless the key names a path (`a/node_modules/b@1`).
function lockOf (spec) {
  const packages = { "": { name: "root", version: "1.0.0" } };
  for (const [id, sections] of Object.entries(spec)) {
    const at = id.lastIndexOf("@");
    const where = id.slice(0, at);
    packages[`node_modules/${where}`] = { version: id.slice(at + 1), resolved: `https://registry/${where}.tgz`, integrity: "sha512-x", ...sections };
  }
  return packages;
}

describe("couplingGroups: the changed names npm can only move together (PERF-4830)", () => {
  const groupsOf = (base, head) => couplingGroups(base, head, deltaNames(lockDelta({ packages: base }, { packages: head })));

  it("groups two packages that peer-pin each other exactly (vitest and @vitest/coverage-v8, pewpew#438)", () => {
    const base = lockOf({
      "vitest@5.0.3": { peerDependencies: { "@vitest/coverage-v8": "5.0.3" } },
      "@vitest/coverage-v8@5.0.3": { peerDependencies: { vitest: "5.0.3" } },
      "lodash@4.17.20": {}
    });
    const head = lockOf({
      "vitest@5.0.5": { peerDependencies: { "@vitest/coverage-v8": "5.0.5" } },
      "@vitest/coverage-v8@5.0.5": { peerDependencies: { vitest: "5.0.5" } },
      "lodash@4.17.21": {}
    });
    assert.deepEqual(groupsOf(base, head), [["@vitest/coverage-v8", "vitest"], ["lodash"]]);
  });

  it("groups a package with the children it pins one way, which an alphabetical split tried first and held (next and @next/*, ppaas-controller#559)", () => {
    const base = lockOf({
      "next@16.5.1": { dependencies: { "@next/env": "16.5.1" }, optionalDependencies: { "@next/swc-linux-x64-gnu": "16.5.1" } },
      "@next/env@16.5.1": {},
      "@next/swc-linux-x64-gnu@16.5.1": { optional: true }
    });
    const head = lockOf({
      "next@16.5.3": { dependencies: { "@next/env": "16.5.3" }, optionalDependencies: { "@next/swc-linux-x64-gnu": "16.5.3" } },
      "@next/env@16.5.3": {},
      "@next/swc-linux-x64-gnu@16.5.3": { optional: true }
    });
    assert.deepEqual(groupsOf(base, head), [["@next/env", "@next/swc-linux-x64-gnu", "next"]]);
  });

  it("groups a whole family that peer-pins one core package, not pairs of it (@tiptap/*, ppaas-controller#559)", () => {
    const family = (v) => lockOf({
      [`@tiptap/core@${v}`]: { peerDependencies: { "@tiptap/pm": v } },
      [`@tiptap/pm@${v}`]: {},
      [`@tiptap/react@${v}`]: { peerDependencies: { "@tiptap/core": v, "@tiptap/pm": v } },
      [`@tiptap/starter-kit@${v}`]: { dependencies: { "@tiptap/core": v } },
      [`@tiptap/extension-image@${v}`]: { peerDependencies: { "@tiptap/core": v } }
    });
    assert.deepEqual(groupsOf(family("3.35.2"), family("3.35.3")),
      [["@tiptap/core", "@tiptap/extension-image", "@tiptap/pm", "@tiptap/react", "@tiptap/starter-kit"]]);
  });

  it("does not group what a range lets move apart", () => {
    const base = lockOf({ "express@4.18.0": { dependencies: { "body-parser": "^1.20.0" } }, "body-parser@1.20.0": {} });
    const head = lockOf({ "express@4.18.2": { dependencies: { "body-parser": "^1.20.0" } }, "body-parser@1.20.3": {} });
    assert.deepEqual(groupsOf(base, head), [["body-parser"], ["express"]]);
  });

  it("does not group a package with a newer dependency its old range already admits, which can move alone (code review on PERF-4830)", () => {
    // The head's A needs B 1.20.3; the base's A's ^1.20.0 admits it, so `npm update
    // body-parser` moves B alone and `npm update express` pulls it along. Grouped,
    // a broken express would have held an innocent body-parser with it.
    const base = lockOf({ "express@4.18.0": { dependencies: { "body-parser": "^1.20.0" } }, "body-parser@1.20.0": {} });
    const head = lockOf({ "express@4.18.2": { dependencies: { "body-parser": "^1.20.3" } }, "body-parser@1.20.3": {} });
    assert.deepEqual(groupsOf(base, head), [["body-parser"], ["express"]]);
  });

  it("ignores a pin already unmet on its own side, which npm lives with (next -> postcss, ppaas-controller)", () => {
    const base = lockOf({ "next@16.5.1": { dependencies: { postcss: "8.5.23" } }, "postcss@8.5.26": {} });
    const head = lockOf({ "next@16.5.3": { dependencies: { postcss: "8.5.23" } }, "postcss@8.5.27": {} });
    assert.deepEqual(groupsOf(base, head), [["next"], ["postcss"]]);
  });

  it("groups a package with a transitive its new version adds and with one its old version needed that the PR removed, since neither moves without it", () => {
    const base = lockOf({
      "write-excel-file@4.1.1": { dependencies: { archiver: "^7.0.0" } }, "archiver@7.0.1": {},
      "@tiptap/starter-kit@3.35.2": { dependencies: { "@tiptap/extension-bold": "3.35.2" } }, "@tiptap/extension-bold@3.35.2": {}
    });
    const head = lockOf({
      "write-excel-file@4.1.21": { dependencies: { "archiver-node": "^9.0.0" } }, "archiver-node@9.0.1": {},
      "@tiptap/starter-kit@3.35.3": {}
    });
    assert.deepEqual(groupsOf(base, head), [["@tiptap/extension-bold", "@tiptap/starter-kit"], ["archiver", "archiver-node", "write-excel-file"]]);
  });

  it("does not group an optional dependency one side does not install", () => {
    const base = lockOf({ "chokidar@3.5.0": { optionalDependencies: { fsevents: "2.3.2" } }, "fsevents@2.3.2": { optional: true } });
    const head = lockOf({ "chokidar@3.5.3": { optionalDependencies: { fsevents: "2.3.3" } } });
    assert.deepEqual(groupsOf(base, head), [["chokidar"], ["fsevents"]]);
  });

  it("resolves a nested copy as npm does, nearest first", () => {
    const base = lockOf({ "a@1.0.0": { dependencies: { b: "1.0.0" } }, "a/node_modules/b@1.0.0": {}, "b@2.0.0": {} });
    const head = lockOf({ "a@1.1.0": { dependencies: { b: "1.1.0" } }, "a/node_modules/b@1.1.0": {}, "b@2.0.1": {} });
    assert.deepEqual(groupsOf(base, head), [["a", "b"]]);
  });
});

describe("splitIntoTwo with a ledger: cut between coupling groups, never through one (PERF-4830)", () => {
  const ledgerOf = (...groups) => {
    const ledger = newLedger([]);
    for (const group of groups) { for (const name of group) { ledger.unitOf.set(name, group.join(",")); } }
    return ledger;
  };

  it("takes whole groups up to half the names into the first half", () => {
    const ledger = ledgerOf(["a", "b"], ["c"], ["d", "e", "f"], ["g"]);
    assert.deepEqual(splitIntoTwo(["a", "b", "c", "d", "e", "f", "g"], ledger), [["a", "b", "c"], ["d", "e", "f", "g"]]);
  });

  it("takes at least one group, however big", () => {
    const ledger = ledgerOf(["a", "b", "c", "d"], ["e"]);
    assert.deepEqual(splitIntoTwo(["a", "b", "c", "d", "e"], ledger), [["a", "b", "c", "d"], ["e"]]);
  });

  it("returns a subset that is one group whole, registered as a pin group so it is settled as one", () => {
    const ledger = ledgerOf(["a", "b", "c"]);
    assert.deepEqual(splitIntoTwo(["a", "c"], ledger), [["a", "c"]]);
    assert.equal(ledger.pinGroups.has("a,c"), true);
  });

  it("splits by name as before when nothing is grouped", () => {
    assert.deepEqual(splitIntoTwo(["a", "b", "c"], newLedger([])), [["a"], ["b", "c"]]);
  });
});

describe("units: registerUnit and queueUnit keep a coupling group together after seeding (code review on PERF-4830)", () => {
  it("registers a pin group and points every member's unit at it", () => {
    const ledger = newLedger([]);
    registerUnit(ledger, ["p", "t"]);
    assert.equal(ledger.pinGroups.has("p,t"), true);
    assert.deepEqual([...ledger.unitOf], [["p", "p,t"], ["t", "p,t"]]);
  });

  it("keeps a group taken back by the repair together through a later split", () => {
    const ledger = newLedger([entry("p", "1", "2"), entry("t", "1", "2"), entry("x", "1", "2")]);
    hold(ledger, "t", "not-reproducible", "moved nothing alone");
    settleRepairFailure(ledger, 3, ["p"], "unrepairable", ["node_modules/p -> t"]);
    assert.deepEqual(ledger.queue, [["p", "t"]]);
    assert.deepEqual(splitIntoTwo(["p", "t", "x"], ledger), [["p", "t"], ["x"]]);
  });

  it("queues a name with the rest of its unit not yet settled, once", () => {
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2"), entry("c", "1", "2")]);
    for (const name of ["a", "b", "c"]) { ledger.unitOf.set(name, "a,b,c"); }
    ledger.accepted.push(entry("c", "1", "2"));
    queueUnit(ledger, "a");
    queueUnit(ledger, "b");
    assert.deepEqual(ledger.queue, [["a", "b"]]);
    assert.equal(ledger.pinGroups.has("a,b"), true);
  });

  it("queues a name alone when nothing else of its unit is left", () => {
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2")]);
    for (const name of ["a", "b"]) { ledger.unitOf.set(name, "a,b"); }
    ledger.accepted.push(entry("b", "1", "2"));
    queueUnit(ledger, "a");
    assert.deepEqual(ledger.queue, [["a"]]);
  });

  it("re-queues a repeated failing delta by unit, never a group member alone (the failedDeltas branch)", () => {
    const ledger = newLedger([entry("zz-parent", "1", "2"), entry("@aa/child", "1", "2"), entry("lodash", "1", "2")]);
    registerUnit(ledger, ["@aa/child", "zz-parent"]);
    const delta = [entry("@aa/child", "1", "2"), entry("lodash", "1", "2"), entry("zz-parent", "1", "2")];
    ledger.failedDeltas.add("@aa/child,lodash,zz-parent");
    settleFail(ledger, 4, ["@aa/child", "lodash", "zz-parent"], delta, "boom");
    assert.deepEqual(ledger.queue, [["@aa/child", "zz-parent"], ["lodash"]]);
  });

  it("merges a take-back's names into the units they belong to, so no member is split off its partners", () => {
    const ledger = newLedger(["p", "q", "s"].map((name) => entry(name, "1", "2")));
    for (const name of ["p", "q", "s"]) { ledger.unitOf.set(name, name); }
    registerUnit(ledger, ["p", "q"]);
    registerUnit(ledger, ["p", "s"]);
    assert.deepEqual(["p", "q", "s"].map((name) => ledger.unitOf.get(name)), ["p,q,s", "p,q,s", "p,q,s"]);
    assert.ok(ledger.pinGroups.has("p,s"));
  });

  it("takes back a held partner with the rest of its held unit, not alone", () => {
    const ledger = newLedger(["p", "q", "s"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["p", "q"]);
    settleRepairFailure(ledger, 1, ["p", "q"], "unrepairable");
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["p", "lockfile-unrepairable"], ["q", "lockfile-unrepairable"]]);
    settleRepairFailure(ledger, 2, ["s"], "unrepairable", ["node_modules/s -> p"]);
    assert.deepEqual(ledger.queue, [["p", "q", "s"]]);
    assert.deepEqual(ledger.held_back, []);
    assert.deepEqual(["p", "q", "s"].map((name) => ledger.unitOf.get(name)), ["p,q,s", "p,q,s", "p,q,s"]);
  });

  it("takes back a held partner with its unit members still queued elsewhere, so none of them runs alone first", () => {
    const ledger = newLedger(["p", "q", "s", "x"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["p", "q"]);
    hold(ledger, "p", "not-reproducible", "moved nothing alone");
    ledger.queue.push(["q", "x"]);
    settleRepairFailure(ledger, 2, ["s"], "unrepairable", ["node_modules/s -> p"]);
    assert.deepEqual(ledger.queue, [["x"], ["p", "q", "s"]]);
    assert.ok(ledger.pinRetried.has("p"));
    assert.ok(!ledger.pinRetried.has("q"));
    assert.deepEqual(["p", "q", "s"].map((name) => ledger.unitOf.get(name)), ["p,q,s", "p,q,s", "p,q,s"]);
  });

  it("drops a queued subset the take-back empties", () => {
    const ledger = newLedger(["p", "q", "s"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["p", "q"]);
    hold(ledger, "p", "not-reproducible", "moved nothing alone");
    ledger.queue.push(["q"]);
    settleRepairFailure(ledger, 2, ["s"], "unrepairable", ["node_modules/s -> p"]);
    assert.deepEqual(ledger.queue, [["p", "q", "s"]]);
  });

  it("completes a popped subset with the rest of its unit still queued, when the unit grew after it was queued", () => {
    const ledger = newLedger(["a", "b", "c", "x"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["a", "b"]);
    ledger.queue.push(["a", "b"], ["c", "x"]);
    registerUnit(ledger, ["a", "c"]);
    const popped = ledger.queue.shift();
    assert.deepEqual(expandToUnits(ledger, popped), ["a", "b", "c"]);
    assert.deepEqual(ledger.queue, [["x"]]);
  });

  it("leaves a subset alone when nothing else of its units is waiting, and never adds a settled member", () => {
    const ledger = newLedger(["a", "b", "c"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["a", "b", "c"]);
    hold(ledger, "c", "curation-403", "blocked");
    assert.deepEqual(expandToUnits(ledger, ["a", "b"]), ["a", "b"]);
    assert.deepEqual(ledger.queue, []);
  });

  it("registers a subset that is all of one unit, or what is left of one, so a failure settles it whole at once", () => {
    const ledger = newLedger(["a", "b", "c", "lodash"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["a", "b", "c"]);
    ledger.unitOf.set("lodash", "lodash");
    registerIfOneUnit(ledger, ["a", "b"]);
    assert.ok(ledger.pinGroups.has("a,b"));
    registerIfOneUnit(ledger, ["a", "lodash"]);
    assert.ok(!ledger.pinGroups.has("a,lodash"));
    settleUpdateFailure(ledger, 1, ["a", "b"], "install-error", "boom");
    settleUpdateFailure(ledger, 2, ["a", "b"], "install-error", "boom");
    assert.deepEqual(ledger.queue, [["a", "b"]]);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["a", "install-failed"], ["b", "install-failed"]]);
  });

  it("never shrinks a unit: registering what is left of one keeps the whole as every member's unit", () => {
    const ledger = newLedger(["a", "b", "c"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["a", "b", "c"]);
    registerUnit(ledger, ["a", "b"]);
    assert.deepEqual(["a", "b", "c"].map((name) => ledger.unitOf.get(name)), ["a,b,c", "a,b,c", "a,b,c"]);
    assert.ok(ledger.pinGroups.has("a,b"));
    registerUnit(ledger, ["a", "b", "c", "d"]);
    assert.deepEqual(["a", "b", "c", "d"].map((name) => ledger.unitOf.get(name)), ["a,b,c,d", "a,b,c,d", "a,b,c,d", "a,b,c,d"]);
  });
});

describe("oneWayNeeds and holdStranded: a package needing one held at baseline is settled without a trial (PERF-4830)", () => {
  const needsOf = (base, head) => oneWayNeeds(base, head, deltaNames(lockDelta({ packages: base }, { packages: head })));

  it("records a newer dependency the head needs that the base does not carry", () => {
    const base = lockOf({ "@aws-sdk/client-s3@3.900.0": { dependencies: { "@aws-sdk/core": "^3.900.0" } }, "@aws-sdk/core@3.900.0": {} });
    const head = lockOf({ "@aws-sdk/client-s3@3.982.0": { dependencies: { "@aws-sdk/core": "^3.982.2" } }, "@aws-sdk/core@3.982.2": {} });
    assert.deepEqual([...needsOf(base, head)], [["@aws-sdk/client-s3", ["@aws-sdk/core"]]]);
  });

  it("records nothing when the base's copy already meets the head's range", () => {
    const base = lockOf({ "express@4.18.0": { dependencies: { "body-parser": "^1.20.0" } }, "body-parser@1.20.3": {} });
    const head = lockOf({ "express@4.18.2": { dependencies: { "body-parser": "^1.20.3" } }, "body-parser@1.20.4": {} });
    assert.deepEqual([...needsOf(base, head)], []);
  });

  it("holds a name whose need is convicted, says why, and leaves the rest to try", () => {
    const ledger = newLedger([entry("core", "1", "2"), entry("client", "1", "2"), entry("lodash", "1", "2")]);
    ledger.needs.set("client", ["core"]);
    ledger.culprits.push({ ...entry("core", "1", "2"), reason: "validate-failed" });
    assert.deepEqual(holdStranded(ledger, ["client", "lodash"]), ["lodash"]);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["client", "lockfile-unrepairable"]]);
    assert.match(ledger.held_back[0].detail, /needs core's new version.*core stays at baseline \(convicted\)/);
  });

  it("holds the whole pin group when one member is stranded, since they move only together", () => {
    const ledger = newLedger([entry("core", "1", "2"), entry("a", "1", "2"), entry("b", "1", "2")]);
    registerUnit(ledger, ["a", "b"]);
    ledger.needs.set("a", ["core"]);
    hold(ledger, "core", "curation-403", "blocked");
    assert.deepEqual(holdStranded(ledger, ["a", "b"]), []);
    assert.deepEqual(ledger.held_back.slice(1).map((h) => h.name), ["a", "b"]);
    assert.match(ledger.held_back[2].detail, /moves only together with a/);
  });

  it("holds a stranded member's whole unit, not only the member, when the subset holds several units", () => {
    const ledger = newLedger(["core", "a", "b", "c", "lodash", "semver"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["a", "b", "c"]);
    registerUnit(ledger, ["lodash", "semver"]);
    ledger.needs.set("a", ["core"]);
    ledger.culprits.push({ ...entry("core", "1", "2"), reason: "validate-failed" });
    hold(ledger, "c", "curation-403", "blocked");
    assert.deepEqual(holdStranded(ledger, ["a", "b", "lodash", "semver"]), ["lodash", "semver"]);
    assert.deepEqual(ledger.held_back.slice(1).map((h) => [h.name, h.reason]), [["a", "lockfile-unrepairable"], ["b", "lockfile-unrepairable"]]);
    assert.match(ledger.held_back[2].detail, /moves only together with a, which does/);
  });

  it("holds a stranded member's unit partners queued elsewhere, so no later trial moves them without it", () => {
    const ledger = newLedger(["core", "a", "b", "lodash"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["a", "b"]);
    ledger.needs.set("a", ["core"]);
    ledger.culprits.push({ ...entry("core", "1", "2"), reason: "validate-failed" });
    assert.deepEqual(holdStranded(ledger, ["a", "lodash"]), ["lodash"]);
    assert.deepEqual(ledger.held_back.map((h) => h.name), ["a", "b"]);
    assert.ok(ledger.stranded.has("b"));
  });

  it("strands on a coupling group held whole as not-isolatable, since nothing reopens it", () => {
    const ledger = newLedger(["hub", "x", "dep", "lodash"].map((name) => entry(name, "1", "2")));
    registerUnit(ledger, ["hub", "x"]);
    ledger.needs.set("dep", ["hub"]);
    settleFail(ledger, 1, ["hub", "x"], [entry("hub", "1", "2"), entry("x", "1", "2")], "boom");
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["hub", "not-isolatable"], ["x", "not-isolatable"]]);
    assert.equal(retryNotIsolatable(ledger), false);
    assert.deepEqual(holdStranded(ledger, ["dep", "lodash"]), ["lodash"]);
    assert.match(ledger.held_back.find((h) => h.name === "dep").detail, /needs hub's new version.*held back: not-isolatable/);
  });

  it("records each need's range and whether it is a peer, for the hold-time check", () => {
    const base = lockOf({ "@aws-sdk/client-s3@3.900.0": { dependencies: { "@aws-sdk/core": "^3.900.0" } }, "@aws-sdk/core@3.900.0": {} });
    const head = lockOf({ "@aws-sdk/client-s3@3.982.0": { dependencies: { "@aws-sdk/core": "^3.982.2" } }, "@aws-sdk/core@3.982.2": {} });
    const edges = new Map();
    oneWayNeeds(base, head, deltaNames(lockDelta({ packages: base }, { packages: head })), edges);
    assert.deepEqual([...edges], [["@aws-sdk/client-s3 -> @aws-sdk/core", [{ range: "^3.982.2", peer: null }]]]);
  });

  const strandedOn = (peer, accepted) => {
    const ledger = newLedger([entry("core", "1.0.0", "2.0.0"), entry("client", "1.0.0", "2.0.0")]);
    ledger.needs.set("client", ["core"]);
    ledger.needEdges.set("client -> core", [{ range: "^2.0.0", peer }]);
    ledger.culprits.push({ ...entry("core", "1.0.0", "2.0.0"), reason: "validate-failed" });
    return { ledger, left: holdStranded(ledger, ["client"], accepted) };
  };

  it("does not strand a need the repair can meet by nesting another accepted copy in range", () => {
    const { ledger, left } = strandedOn(null, lockOf({ "core@1.0.0": {}, "tool@1.0.0": {}, "tool/node_modules/core@2.0.0": {} }));
    assert.deepEqual(left, ["client"]);
    assert.deepEqual(ledger.held_back, []);
  });

  it("still strands a peer need, which the repair never nests, and a need no accepted copy is in range for", () => {
    const nested = lockOf({ "core@1.0.0": {}, "tool@1.0.0": {}, "tool/node_modules/core@2.0.0": {} });
    assert.deepEqual(strandedOn("required", nested).left, []);
    const { ledger, left } = strandedOn(null, lockOf({ "core@1.0.0": {} }));
    assert.deepEqual(left, []);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["client", "lockfile-unrepairable"]]);
  });

  it("follows a chain to a fixed point: a needs b, b needs a convicted core, so both are held", () => {
    const ledger = newLedger(["core", "a", "b", "c", "lodash"].map((name) => entry(name, "1", "2")));
    ledger.needs.set("a", ["b"]);
    ledger.needs.set("b", ["c"]);
    ledger.needs.set("c", ["core"]);
    ledger.culprits.push({ ...entry("core", "1", "2"), reason: "validate-failed" });
    assert.deepEqual(holdStranded(ledger, ["a", "b", "c", "lodash"]), ["lodash"]);
    assert.deepEqual(ledger.held_back.map((h) => h.name).sort(), ["a", "b", "c"]);
    assert.match(ledger.held_back.find((h) => h.name === "a").detail, /needs b's new version.*b stays at baseline \(held back: lockfile-unrepairable\)/);
  });

  it("does not strand on a hold the pin-partner take-back may still undo, and never takes a stranded name back", () => {
    const ledger = newLedger([entry("child", "1", "2"), entry("parent", "1", "2"), entry("other", "1", "2")]);
    ledger.needs.set("parent", ["child"]);
    hold(ledger, "child", "not-reproducible", "moved nothing alone");
    assert.deepEqual(holdStranded(ledger, ["parent"]), ["parent"]);
    ledger.culprits.push({ ...entry("other", "1", "2"), reason: "validate-failed" });
    ledger.needs.set("child", ["other"]);
    ledger.held_back.length = 0;
    holdStranded(ledger, ["child"]);
    settleRepairFailure(ledger, 9, ["parent"], "unrepairable", ["node_modules/parent -> child"]);
    assert.deepEqual(ledger.queue, []);
    assert.equal(ledger.held_back.find((h) => h.name === "parent").reason, "lockfile-unrepairable");
  });
});

describe("I5: manifest and range checks", () => {
  it("lists every dirty path except the lockfile", () => {
    assert.deepEqual(dirtyPathsFromPorcelain(" M package-lock.json\n M packages/foo/package.json\n?? .github/aw/rogue\n"),
      ["packages/foo/package.json", ".github/aw/rogue"]);
    assert.deepEqual(dirtyPathsFromPorcelain(" M package-lock.json\n"), []);
  });

  // Porcelain paths are root-relative, so from a subdirectory project only
  // that project's own lockfile is excused - not the root's.
  it("excuses only the project's own lockfile when run from a subdirectory", () => {
    assert.deepEqual(dirtyPathsFromPorcelain(" M sub/package-lock.json\n M sub/package.json\n", "sub/"), ["sub/package.json"]);
    assert.deepEqual(dirtyPathsFromPorcelain(" M package-lock.json\n M sub/package-lock.json\n", "sub/"), ["package-lock.json"]);
  });

  it("reads npm's invalid marker from every root dependency", () => {
    const ls = { dependencies: { lodash: { version: "4.17.21" }, semver: { version: "8.0.0", invalid: "\"^7.5.0\" from the root project" }, optional: {} } };
    assert.deepEqual(rangeViolationsFromLs(JSON.stringify(ls)), ["semver"]);
    assert.deepEqual(rangeViolationsFromLs("{}"), []);
  });

  it("reads a workspace's own out-of-range dependency, once", () => {
    // npm ls --depth=1 as it printed in active-monitoring with a workspace's
    // vitest range set to ^6.0.0: the hoisted copy is flagged at the top level
    // and again under the workspace (counted once); a copy nested in the
    // workspace only under it.
    const hoisted = { version: "5.0.3", invalid: "\"^6.0.0\" from controller" };
    const ls = {
      dependencies: {
        vitest: hoisted,
        "@fs/ppaas-controller": {
          version: "6.10.0", resolved: "file:../controller",
          dependencies: { vitest: hoisted, jsdom: { version: "29.0.0", invalid: "\"^30.0.0\" from controller" }, react: { version: "19.0.0" } }
        },
        lodash: { version: "4.17.21", dependencies: { other: { version: "1.0.0", invalid: "\"^2\" from lodash" } } }
      }
    };
    assert.deepEqual(rangeViolationsFromLs(JSON.stringify(ls)), ["vitest", "jsdom (in @fs/ppaas-controller)"]);
  });

  it("treats unreadable npm ls output as unknown, not clean", () => {
    assert.equal(rangeViolationsFromLs(""), null);
    assert.equal(rangeViolationsFromLs("npm error"), null);
    assert.equal(rangeViolationsFromLs("[]"), null);
    assert.equal(rangeViolationsFromLs(JSON.stringify({ dependencies: [] })), null);
  });

  it("counts only violations the baseline did not already have", () => {
    assert.deepEqual(newRangeViolations(["semver", "lodash"], new Set(["semver"])), ["lodash"]);
  });
});

describe("the ledger", () => {
  const changed = [entry("lodash", "4.17.20", "4.17.21"), entry("semver", "7.5.0", "7.5.1"), entry("left-pad", "1.3.0", "1.3.1")];

  it("prunes names already in any bucket and skips empty subsets", () => {
    const ledger = newLedger(changed);
    ledger.culprits.push({ name: "lodash" });
    ledger.held_back.push({ name: "semver" });
    assert.deepEqual(pruneSubset(ledger, ["lodash", "semver", "left-pad"]), ["left-pad"]);
    ledger.accepted.push({ name: "x" });
    assert.deepEqual(pruneSubset(ledger, ["left-pad", "x", "y"]), ["left-pad", "y"]);
    assert.deepEqual([...ledger.pinGroups], [], "a subset that is not a pin group registers none when pruned");
    queuePush(ledger, []);
    assert.deepEqual(ledger.queue, []);
  });

  it("gives a held-back record the changed-set versions, or nulls when the name is not in it", () => {
    const ledger = newLedger(changed);
    assert.deepEqual(heldBackEntry(ledger, "semver", "curation-403", "blocked"),
      { path: "node_modules/semver", name: "semver", from: "7.5.0", to: "7.5.1", reason: "curation-403", detail: "blocked" });
    assert.deepEqual(heldBackEntry(ledger, "ghost", "budget-exhausted"),
      { name: "ghost", from: null, to: null, reason: "budget-exhausted", detail: "" });
  });
});

describe("I4: an install failure never convicts", () => {
  it("holds a single name with its log", () => {
    const ledger = newLedger([entry("lodash", "1", "2")]);
    settleUpdateFailure(ledger, 1, ["lodash"], "eresolve", "npm error code ERESOLVE");
    assert.deepEqual(ledger.culprits, []);
    assert.equal(ledger.held_back[0].reason, "install-failed");
    assert.equal(ledger.held_back[0].detail, "npm error code ERESOLVE");
    assert.deepEqual(ledger.trials, [{ n: 1, requested: "lodash", result: "eresolve" }]);
  });

  it("splits a wider subset instead of holding it whole", () => {
    const ledger = newLedger([]);
    settleUpdateFailure(ledger, 3, ["a", "b", "c"], "install-error", "boom");
    assert.deepEqual(ledger.queue, [["a"], ["b", "c"]]);
    assert.deepEqual(ledger.held_back, []);
    assert.deepEqual(ledger.culprits, []);
  });

  it("retries a pin group whole after an install failure, then holds it whole, never splitting it (PERF-4830)", () => {
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2")]);
    ledger.pinGroups.add("a,b");
    settleUpdateFailure(ledger, 7, ["a", "b"], "install-error", "npm error code ECONNRESET");
    assert.deepEqual(ledger.queue, [["a", "b"]]);
    assert.deepEqual(ledger.held_back, []);
    ledger.queue.length = 0;
    settleUpdateFailure(ledger, 8, ["a", "b"], "install-error", "npm error code ECONNRESET");
    assert.deepEqual(ledger.queue, []);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["a", "install-failed"], ["b", "install-failed"]]);
    assert.deepEqual(ledger.culprits, []);
  });

  it("convicts the one member of a failing pin group its delta blames, since the other did not move and nothing was reverted under it", () => {
    // A group exists because a moved member needs its partner at a new
    // version; a delta holding only `a` means `b` did not need to move, so `a`
    // really was tried alone, and failed.
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2")]);
    ledger.pinGroups.add("a,b");
    settleFail(ledger, 9, ["a", "b"], [entry("a", "1", "2")], "red");
    assert.deepEqual(ledger.culprits.map((c) => c.name), ["a"]);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["b", "not-reproducible"]]);
  });

  it("keeps a pin group of three together when a member is pruned before its retry, instead of splitting the rest (summersjc on #33)", () => {
    // c did not move, so it is held; x moved along and is tried alone first.
    // Retried, the group is pruned to a,b - still a group, so a second
    // failure holds them together rather than splitting them apart.
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2"), entry("c", "1", "2"), entry("x", "1", "2")]);
    ledger.pinGroups.add("a,b,c");
    settleFail(ledger, 1, ["a", "b", "c"], [entry("a", "1", "2"), entry("b", "1", "2"), entry("x", "1", "2")], "red");
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["c", "not-reproducible"]]);
    assert.deepEqual(ledger.queue, [["x"], ["a", "b", "c"]]);
    ledger.queue.length = 0;
    ledger.accepted.push(entry("x", "1", "2"));
    const next = pruneSubset(ledger, ["a", "b", "c"]);
    assert.deepEqual(next, ["a", "b"]);
    assert.equal(ledger.pinGroups.has("a,b"), true);
    settleFail(ledger, 2, next, [entry("a", "1", "2"), entry("b", "1", "2")], "red");
    assert.deepEqual(ledger.culprits, []);
    assert.deepEqual(ledger.queue, []);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]),
      [["c", "not-reproducible"], ["a", "not-isolatable"], ["b", "not-isolatable"]]);
  });

  it("holds a single name whose trial lockfile could not be repaired, with the edges that broke", () => {
    const ledger = newLedger([entry("p", "1", "2")]);
    settleRepairFailure(ledger, 4, ["p"], "no accepted version can stand in for a settled package here: node_modules/p -> t");
    assert.deepEqual(ledger.culprits, []);
    assert.equal(ledger.held_back[0].reason, "lockfile-unrepairable");
    assert.match(ledger.held_back[0].detail, /node_modules\/p -> t/);
    assert.deepEqual(ledger.trials, [{ n: 4, requested: "p", result: "lockfile-unrepairable" }]);
  });

  it("does not hold a single name a second time when it is already held, so its first reason stands", () => {
    for (const settle of [
      (ledger) => settleRepairFailure(ledger, 6, ["p"], "edges"),
      (ledger) => settleUpdateFailure(ledger, 6, ["p"], "install-error", "boom")
    ]) {
      const ledger = newLedger([]);
      ledger.held_back.push({ name: "p", reason: "curation-403", detail: "blocked by curation" });
      settle(ledger);
      assert.deepEqual(ledger.held_back, [{ name: "p", reason: "curation-403", detail: "blocked by curation" }]);
      assert.equal(ledger.trials.length, 1);
    }
  });

  it("splits a wider subset whose lockfile could not be repaired, so the other half can still be accepted", () => {
    const ledger = newLedger([]);
    settleRepairFailure(ledger, 5, ["a", "b", "c"], "edges");
    assert.deepEqual(ledger.queue, [["a"], ["b", "c"]]);
    assert.deepEqual(ledger.held_back, []);
    assert.deepEqual(ledger.culprits, []);
  });

  it("holds every unsettled name of a curation-refused subset", () => {
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "a", reason: "curation-403" });
    settleUpdateFailure(ledger, 2, ["a", "b"], "curation-403", "");
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason, h.detail]), [["a", "curation-403", undefined], ["b", "curation-403", "blocked by curation"]]);
    assert.deepEqual(ledger.trials, [{ n: 2, requested: "a,b", result: "curation-403" }]);
  });

  it("holds an audit-fix failure and a manifest violation, never convicts them", () => {
    const ledger = newLedger([]);
    settleAuditFailure(ledger, 1, ["a"], "npm error code E403");
    settleManifestViolation(ledger, 2, ["b"], "package.json changed outside declared updates");
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["a", "audit-fix-failed"], ["b", "audit-fix-conflict"]]);
    assert.deepEqual(ledger.trials.map((t) => t.result), ["audit-fix-failed", "manifest-violation"]);
    assert.deepEqual(ledger.culprits, []);
  });
});

describe("auditFixFailed", () => {
  it("trusts exit 0", () => {
    assert.equal(auditFixFailed(0, "npm error code E403", false), false);
  });

  it("trusts exit 1 only with a readable report and no named failure", () => {
    assert.equal(auditFixFailed(1, "found 3 vulnerabilities", true), false);
    assert.equal(auditFixFailed(1, "npm warn ERESOLVE overriding peer dependency", true), false);
    assert.equal(auditFixFailed(1, "found 3 vulnerabilities", false), true);
    assert.equal(auditFixFailed(1, NOTICE("lodash", "9.9.9"), true), true);
    assert.equal(auditFixFailed(1, "npm error code ERESOLVE", true), true);
  });

  it("never trusts any other status", () => {
    assert.equal(auditFixFailed(2, "", true), true);
  });

  it("does not trust exit 1 with any npm error line, though the classifier calls it install-error (PERF-4728)", () => {
    // A remediation npm cannot fetch: exit 1 and a readable report, like
    // "vulnerabilities remain" - but npm printed an error.
    assert.equal(auditFixFailed(1, "npm error code E404\nnpm error 404 Not Found - GET https://registry/x/-/x-1.0.2.tgz", true), true);
    assert.equal(auditFixFailed(1, "npm error audit endpoint returned an error", true), true);
  });
});

describe("I2: a trial is attributed to its whole delta", () => {
  it("reverts an already-terminal entry to the accepted version, or deletes one the accepted lockfile lacks", () => {
    const ledger = newLedger([]);
    ledger.culprits.push({ name: "bumped" }, { name: "added" });
    const root = { name: "fixture", dependencies: { bumped: "*", kept: "*" } };
    const accepted = lock({ "": root, "node_modules/bumped": installed("1.0.0"), "node_modules/kept": installed("1.0.0") });
    const current = lock({ "": root, "node_modules/bumped": installed("2.0.0"), "node_modules/kept": installed("1.1.0"), "node_modules/added": installed("1.0.0") });
    const { delta, reverted } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.equal(reverted, true);
    assert.deepEqual(delta, [entry("kept", "1.0.0", "1.1.0")]);
    assert.deepEqual(current.packages["node_modules/bumped"], installed("1.0.0"));
    assert.equal(Object.hasOwn(current.packages, "node_modules/added"), false);
  });

  it("leaves the lockfile alone when nothing in the delta is terminal", () => {
    const ledger = newLedger([]);
    const accepted = lock({ "node_modules/a": installed("1.0.0") });
    const current = lock({ "node_modules/a": installed("1.0.1") });
    const { delta, reverted } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.equal(reverted, false);
    assert.deepEqual(delta, [entry("a", "1.0.0", "1.0.1")]);
  });

  // PERF-4829: active-monitoring-pagestats PR #109. The trial installed
  // chromedriver 156, which swapped extract-zip for adm-zip and dropped
  // proxy-from-env 1; chromedriver was already held, so the trial reverted it
  // to 122 - and only it. npm ci then refused the lockfile ("Missing:
  // extract-zip@2.0.1, proxy-from-env@1.1.0, ... from lock file") and the
  // whole bisect aborted with no report.
  it("restores the dependencies a reverted package's older version needs, and drops what only its newer one did", () => {
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "chromedriver" });
    const root = { name: "fixture", dependencies: { chromedriver: "^122.0.0", kept: "^1.0.0" } };
    const accepted = lock({
      "": root,
      "node_modules/chromedriver": installed("122.0.1", { dependencies: { "extract-zip": "^2.0.1", "proxy-from-env": "^1.1.0" } }),
      "node_modules/extract-zip": installed("2.0.1", { dependencies: { yauzl: "^2.10.0" } }),
      "node_modules/yauzl": installed("2.10.0"),
      "node_modules/proxy-from-env": installed("1.1.0"),
      "node_modules/kept": installed("1.0.0")
    });
    const current = lock({
      "": root,
      "node_modules/chromedriver": installed("156.0.0", { dependencies: { "adm-zip": "^0.5.0", "proxy-agent": "^6.0.0", "tcp-port-used": "^1.0.0" } }),
      "node_modules/chromedriver/node_modules/tcp-port-used": installed("1.0.2"),
      "node_modules/adm-zip": installed("0.5.16"),
      "node_modules/proxy-agent": installed("6.5.0", { dependencies: { "agent-base": "^7.0.0" } }),
      "node_modules/agent-base": installed("7.1.4"),
      "node_modules/kept": installed("1.1.0"),
      // An orphan the revert did not cause: not this repair's to remove.
      "node_modules/stray": installed("1.0.0")
    });
    const { delta, reverted, restored, pruned } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.equal(reverted, true);
    assert.deepEqual(missingDependencies(current), [], "npm ci would refuse this lockfile");
    assert.deepEqual(restored, ["node_modules/extract-zip", "node_modules/proxy-from-env", "node_modules/yauzl"]);
    assert.deepEqual(pruned, ["node_modules/adm-zip", "node_modules/agent-base", "node_modules/proxy-agent"]);
    assert.deepEqual(current.packages, { ...accepted.packages, "node_modules/kept": installed("1.1.0"), "node_modules/stray": installed("1.0.0") });
    // Recomputed from the repaired lockfile, so none of chromedriver 156's
    // tree is left to be accepted on a pass.
    assert.deepEqual(delta, [entry("kept", "1.0.0", "1.1.0"), entry("stray", null, "1.0.0")]);
  });

  it("nests a restored dependency under the reverted package when the trial moved the hoisted copy for someone else", () => {
    // axios 2 (accepted on this trial) needs proxy-from-env 2 at the top
    // level; the reverted chromedriver 122 still needs 1.
    const ledger = newLedger([]);
    ledger.culprits.push({ name: "chromedriver" });
    const root = { name: "fixture", dependencies: { axios: "*", chromedriver: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/axios": installed("1.0.0", { dependencies: { "proxy-from-env": "^1.1.0" } }),
      "node_modules/chromedriver": installed("122.0.1", { dependencies: { "proxy-from-env": "^1.1.0" } }),
      "node_modules/proxy-from-env": installed("1.1.0")
    });
    const current = lock({
      "": root,
      "node_modules/axios": installed("2.0.0", { dependencies: { "proxy-from-env": "^2.0.0" } }),
      "node_modules/chromedriver": installed("156.0.0"),
      "node_modules/proxy-from-env": installed("2.0.0")
    });
    const { delta } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(missingDependencies(current), []);
    assert.equal(current.packages["node_modules/proxy-from-env"].version, "2.0.0");
    assert.equal(current.packages["node_modules/chromedriver/node_modules/proxy-from-env"].version, "1.1.0");
    assert.deepEqual(current.packages["node_modules/chromedriver"], accepted.packages["node_modules/chromedriver"]);
    assert.deepEqual(deltaNames(delta), ["axios", "proxy-from-env"]);
  });

  it("puts a dependency back at its hoisted key when only the newer version used what the trial hoisted there", () => {
    // Real npm, chromedriver 122 -> 156: both depend on proxy-agent, 156 on
    // 8.x, which the trial hoisted over 122's 6.5.0. The old edge still
    // resolved to 8.x, kept its tree alive, and 6.5.0 went back nested -
    // a duplicate tree whose every entry landed in the delta.
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "chromedriver" });
    const root = { name: "fixture", dependencies: { chromedriver: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/chromedriver": installed("122.0.6", { dependencies: { "proxy-agent": "^6.4.0" } }),
      "node_modules/proxy-agent": installed("6.5.0", { dependencies: { "agent-base": "^7.1.0" } }),
      "node_modules/agent-base": installed("7.1.4")
    });
    const current = lock({
      "": root,
      "node_modules/chromedriver": installed("156.0.2", { dependencies: { "proxy-agent": "^8.0.0" } }),
      "node_modules/proxy-agent": installed("8.0.2", { dependencies: { "agent-base": "^9.0.0", "quickjs-wasi": "^2.0.0" } }),
      "node_modules/agent-base": installed("9.0.0"),
      "node_modules/quickjs-wasi": installed("2.2.0")
    });
    const { delta, pruned } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(pruned, ["node_modules/agent-base", "node_modules/proxy-agent", "node_modules/quickjs-wasi"]);
    assert.deepEqual(current.packages, accepted.packages);
    assert.deepEqual(delta, []);
  });

  it("restores what the reverted package's nested copies need, not just what it needs itself", () => {
    // x 1 has its own copy of foo, which needs the hoisted bar; x 2 needed
    // neither, so the trial dropped both.
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "x" });
    const root = { name: "fixture", dependencies: { x: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0", { dependencies: { foo: "^1" } }),
      "node_modules/x/node_modules/foo": installed("1.0.0", { dependencies: { bar: "^1" } }),
      "node_modules/bar": installed("1.0.0")
    });
    const current = lock({ "": root, "node_modules/x": installed("2.0.0") });
    const { delta, restored } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(missingDependencies(current), []);
    assert.deepEqual(restored, ["node_modules/bar"]);
    assert.deepEqual(current.packages, accepted.packages);
    assert.deepEqual(delta, []);
  });

  it("never nests a copy of a peer the trial moved, and does not prune the one it has", () => {
    // The eslint-plugin case: the plugin is held, the subset bumped eslint.
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "plugin" });
    const root = { name: "fixture", dependencies: { eslint: "*", plugin: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/eslint": installed("9.0.0"),
      "node_modules/plugin": installed("1.0.0", { peerDependencies: { eslint: ">=9" } })
    });
    const current = lock({
      "": root,
      "node_modules/eslint": installed("10.0.0"),
      "node_modules/plugin": installed("2.0.0", { peerDependencies: { eslint: ">=10" } })
    });
    const { delta } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.equal(Object.hasOwn(current.packages, "node_modules/plugin/node_modules/eslint"), false);
    assert.equal(current.packages["node_modules/eslint"].version, "10.0.0");
    assert.deepEqual(delta, [entry("eslint", "9.0.0", "10.0.0")]);
  });

  it("puts back a required peer nothing provides any more, but not an optional one", () => {
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "x" });
    const root = { name: "fixture", dependencies: { x: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0", { peerDependencies: { needed: "^1", extra: "^1" }, peerDependenciesMeta: { extra: { optional: true } } }),
      "node_modules/needed": installed("1.0.0"),
      "node_modules/extra": installed("1.0.0")
    });
    const current = lock({ "": root, "node_modules/x": installed("2.0.0") });
    const { restored } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(restored, ["node_modules/needed"]);
    assert.equal(Object.hasOwn(current.packages, "node_modules/extra"), false);
  });

  it("restores a dependency whose source moved under the same version", () => {
    // A git dependency at another commit keeps its package.json version.
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "x" });
    const root = { name: "fixture", dependencies: { x: "*" } };
    const fromGit = (sha) => ({ version: "1.0.0", resolved: `git+ssh://git@github.com/o/g.git#${sha}` });
    const accepted = lock({ "": root, "node_modules/x": installed("1.0.0", { dependencies: { g: "github:o/g" } }), "node_modules/g": fromGit("aaa") });
    const current = lock({ "": root, "node_modules/x": installed("2.0.0", { dependencies: { g: "github:o/g" } }), "node_modules/g": fromGit("bbb") });
    revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(current.packages["node_modules/g"], fromGit("aaa"));
  });

  it("reports a settled git package that moved commit under the same version as reverted, so the log can name it", () => {
    // lockDelta compares versions only, so it is empty here; the log named
    // nothing (summersjc on #23).
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "g" });
    const root = { name: "fixture", dependencies: { g: "github:o/g" } };
    const fromGit = (sha) => ({ version: "1.0.0", resolved: `git+ssh://git@github.com/o/g.git#${sha}` });
    const accepted = lock({ "": root, "node_modules/g": fromGit("aaa") });
    const current = lock({ "": root, "node_modules/g": fromGit("bbb") });
    assert.deepEqual(lockDelta(accepted, current), []);
    const { reverted, settled } = revertTerminalEntries(ledger, current, accepted, []);
    assert.equal(reverted, true);
    assert.deepEqual(settled, ["node_modules/g"]);
  });

  it("walks through a dependency the trial kept as accepted, for what the prune removed under it (Copilot on #23)", () => {
    // The prune drops a@2 and c@1.1 but keeps b, which matches the accepted
    // copy; the restore used to stop at b, and c stayed missing.
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "x" });
    const root = { name: "fixture", dependencies: { x: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0", { dependencies: { a: "^1" } }),
      "node_modules/a": installed("1.0.0", { dependencies: { b: "^1" } }),
      "node_modules/b": installed("1.0.0", { dependencies: { c: "^1" } }),
      "node_modules/c": installed("1.0.0")
    });
    const current = lock({
      "": root,
      "node_modules/x": installed("2.0.0", { dependencies: { a: "^2" } }),
      "node_modules/a": installed("2.0.0", { dependencies: { b: "^1" } }),
      "node_modules/b": installed("1.0.0", { dependencies: { c: "^1" } }),
      "node_modules/c": installed("1.1.0")
    });
    const { delta, restored, pruned } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(missingDependencies(current), [], "npm ci would refuse this lockfile");
    assert.deepEqual(pruned, ["node_modules/a", "node_modules/c"]);
    assert.deepEqual(restored, ["node_modules/a", "node_modules/c"]);
    assert.deepEqual(current.packages, accepted.packages);
    assert.deepEqual(delta, []);
  });

  for (const optional of [false, true]) {
    it(`walks through a${optional ? "n optional" : " required"} peer the trial kept as accepted, for what the prune removed under it (Copilot on #23)`, () => {
      const ledger = newLedger([]);
      ledger.held_back.push({ name: "x" });
      const root = { name: "fixture", dependencies: { x: "*" } };
      const meta = optional ? { peerDependenciesMeta: { b: { optional: true } } } : {};
      // What npm flags them: only a peer edge, optional or not, reaches b and c.
      const flags = optional ? { optional: true, peer: true } : { peer: true };
      const accepted = lock({
        "": root,
        "node_modules/x": installed("1.0.0", { dependencies: { a: "^1" } }),
        "node_modules/a": installed("1.0.0", { peerDependencies: { b: "^1" }, ...meta }),
        "node_modules/b": installed("1.0.0", { ...flags, dependencies: { c: "^1" } }),
        "node_modules/c": installed("1.0.0", flags)
      });
      const current = lock({
        "": root,
        "node_modules/x": installed("2.0.0", { dependencies: { a: "^2" } }),
        "node_modules/a": installed("2.0.0", { peerDependencies: { b: "^1" }, ...meta }),
        "node_modules/b": installed("1.0.0", { ...flags, dependencies: { c: "^1" } }),
        "node_modules/c": installed("1.1.0", flags)
      });
      const { delta, restored, pruned } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
      assert.deepEqual(missingDependencies(current), [], "npm ci would refuse this lockfile");
      assert.deepEqual(pruned, ["node_modules/a", "node_modules/c"]);
      assert.deepEqual(restored, ["node_modules/a", "node_modules/c"]);
      assert.deepEqual(current.packages, accepted.packages);
      assert.deepEqual(delta, []);
    });
  }

  it("does not undo a version the trial moved on purpose while walking through a kept dependency", () => {
    // c is in the subset; b, kept as accepted, resolves to the trial's c.
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "x" });
    const root = { name: "fixture", dependencies: { x: "*", c: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0", { dependencies: { b: "^1" } }),
      "node_modules/b": installed("1.0.0", { dependencies: { c: "^1" } }),
      "node_modules/c": installed("1.0.0")
    });
    const current = lock({
      "": root,
      "node_modules/x": installed("2.0.0", { dependencies: { b: "^1" } }),
      "node_modules/b": installed("1.0.0", { dependencies: { c: "^1" } }),
      "node_modules/c": installed("1.1.0")
    });
    const { delta, restored } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(restored, []);
    assert.equal(Object.hasOwn(current.packages, "node_modules/b/node_modules/c"), false);
    assert.deepEqual(delta, [entry("c", "1.0.0", "1.1.0")]);
  });

  it("clears a dev flag the trial left on a dependency the reverted production package now needs (Copilot on #23)", () => {
    // x 1 needs shared; x 2 did not, so in the trial only the dev tool reached
    // shared and npm flagged it dev. Left that way, `npm ci --omit=dev` would
    // install x without it.
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "x" });
    const root = { name: "fixture", dependencies: { x: "*" }, devDependencies: { tool: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0", { dependencies: { shared: "^1" } }),
      "node_modules/tool": installed("1.0.0", { dev: true, dependencies: { shared: "^1" } }),
      "node_modules/shared": installed("1.0.0")
    });
    const acceptedCopy = structuredClone(accepted);
    const current = lock({
      "": root,
      "node_modules/x": installed("2.0.0"),
      "node_modules/tool": installed("1.0.0", { dev: true, dependencies: { shared: "^1" } }),
      "node_modules/shared": installed("1.0.0", { dev: true })
    });
    const { delta, reflagged } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(reflagged, ["node_modules/shared"]);
    assert.deepEqual(current.packages, accepted.packages);
    assert.deepEqual(accepted, acceptedCopy, "the accepted lockfile must not be edited through a shared entry");
    assert.deepEqual(delta, []);
  });

  it("sets the flags of what it copied back from the repaired graph, not the accepted one", () => {
    // In the accepted lockfile only the dev tool reached helper; now the
    // subset's prod package does too, so the copy restored for x is not dev.
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "x" });
    const root = { name: "fixture", dependencies: { x: "*", y: "*" }, devDependencies: { tool: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0", { dev: true }),
      "node_modules/y": installed("1.0.0"),
      "node_modules/tool": installed("1.0.0", { dev: true, dependencies: { x: "^1" } })
    });
    const current = lock({
      "": root,
      "node_modules/x": installed("2.0.0", { dev: true }),
      "node_modules/y": installed("2.0.0", { dependencies: { x: "*" } }),
      "node_modules/tool": installed("1.0.0", { dev: true, dependencies: { x: "^1" } })
    });
    const { reflagged } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(reflagged, ["node_modules/x"]);
    assert.equal(current.packages["node_modules/x"].dev, undefined);
    assert.equal(accepted.packages["node_modules/x"].dev, true);
  });

  it("restores a reverted package's own nested dependencies with it", () => {
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "a" });
    const root = { name: "fixture", dependencies: { a: "*", b: "*" } };
    const accepted = lock({ "": root, "node_modules/a": installed("1.0.0", { dependencies: { b: "^1" } }), "node_modules/a/node_modules/b": installed("1.0.0"), "node_modules/b": installed("2.0.0") });
    const current = lock({ "": root, "node_modules/a": installed("2.0.0", { dependencies: { b: "^2" } }), "node_modules/b": installed("2.0.0") });
    const { delta } = revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
    assert.deepEqual(current.packages, accepted.packages);
    assert.deepEqual(delta, []);
  });

  it("accepts every delta entry on a pass, including ones nobody requested", () => {
    const ledger = newLedger([]);
    const delta = [entry("a", "1", "2"), entry("audit-moved", "1", "2")];
    settlePass(ledger, 4, ["a"], delta);
    assert.deepEqual(ledger.accepted, delta);
    assert.deepEqual(ledger.trials, [{ n: 4, requested: "a", delta, result: "pass" }]);
  });

  it("convicts the one name a failing delta holds, even if it was not requested", () => {
    const ledger = newLedger([]);
    ledger.held_back.push({ name: "b" });
    const delta = [entry("audit-moved", "1", "2")];
    settleFail(ledger, 2, ["a"], delta, "fake-validate: boom\n");
    assert.deepEqual(ledger.culprits, [{ ...entry("audit-moved", "1", "2"), copies: [copy("audit-moved", "1", "2")], reason: "validate-failed", trial: 2, log_excerpt: "fake-validate: boom" }]);
    assert.equal(ledger.held_back.find((h) => h.name === "a").reason, "not-reproducible");
  });

  it("splits a failing delta of several names and requeues both halves", () => {
    const ledger = newLedger([]);
    settleFail(ledger, 1, ["a", "b", "c"], [entry("c", "1", "2"), entry("a", "1", "2"), entry("b", "1", "2")], "");
    assert.deepEqual(ledger.queue, [["a"], ["b", "c"]]);
    assert.deepEqual(ledger.culprits, []);
  });

  it("tries a single name's co-movers alone first, then the name again (PERF-4728)", () => {
    // audit fix moved b along with a. Tried alone, b passes or is convicted,
    // and either way leaves a's next delta.
    const ledger = newLedger([]);
    settleFail(ledger, 3, ["a"], [entry("a", "1", "2"), entry("b", "1", "2")], "red");
    assert.deepEqual(ledger.queue, [["b"], ["a"]]);
    assert.deepEqual(ledger.culprits, []);
  });

  it("holds a name as not-isolatable when it fails again with co-movers it was already tried against", () => {
    // No culprit: which of them breaks validation cannot be told from here.
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2"), entry("c", "1", "2")]);
    const delta = [entry("a", "1", "2"), entry("b", "1", "2"), entry("c", "1", "2")];
    settleFail(ledger, 3, ["a"], delta, "red");
    ledger.queue.length = 0;
    settleFail(ledger, 5, ["a"], delta, "red again");
    assert.deepEqual(ledger.culprits, []);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["a", "not-isolatable"]]);
    assert.match(ledger.held_back[0].detail, /also moved b, c/);
    assert.deepEqual(ledger.queue, []);
  });

  it("keeps a taken-back partner's earlier co-movers in the hold when its pin group fails (Copilot on #33)", () => {
    // b was held not-isolatable because z always moved with it; a then needs b
    // and takes it back. By the group's trial z is settled and out of the
    // delta, so only b's earlier hold still names it.
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2"), entry("z", "1", "2")]);
    const bDelta = [entry("b", "1", "2"), entry("z", "1", "2")];
    settleFail(ledger, 1, ["b"], bDelta, "red");
    ledger.queue.length = 0;
    settleFail(ledger, 2, ["b"], bDelta, "red");
    assert.match(ledger.held_back.find((h) => h.name === "b").detail, /also moved z/);
    settleRepairFailure(ledger, 3, ["a"], "a -> b unmet", ["a -> b"]);
    assert.deepEqual(ledger.queue, [["a", "b"]]);
    ledger.queue.length = 0;
    settleFail(ledger, 4, ["a", "b"], [entry("a", "1", "2"), entry("b", "1", "2")], "red");
    const held = Object.fromEntries(ledger.held_back.map((h) => [h.name, h]));
    assert.deepEqual([held.a.reason, held.b.reason], ["not-isolatable", "not-isolatable"]);
    assert.match(held.b.detail, /^coupling group: a, b - npm moves these only together.*; before that, .*also moved z/);
    assert.doesNotMatch(held.a.detail, /before that/);
  });

  it("takes a not-isolatable hold back once, queued alone, when the queue is empty", () => {
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2")]);
    const delta = [entry("a", "1", "2"), entry("b", "1", "2")];
    settleFail(ledger, 1, ["a"], delta, "red");
    ledger.queue.length = 0;
    settleFail(ledger, 2, ["a"], delta, "red");
    assert.equal(retryNotIsolatable(ledger), true);
    assert.deepEqual(ledger.queue, [["a"]]);
    assert.deepEqual(ledger.held_back, []);
    // Retried and still not alone: held for good, not retried again.
    ledger.queue.length = 0;
    settleFail(ledger, 3, ["a"], delta, "red");
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["a", "not-isolatable"]]);
    assert.equal(retryNotIsolatable(ledger), false);
  });

  it("puts a not-isolatable hold back as it was when the budget runs out before its retry runs", () => {
    // Its co-movers are what a human needs; budget-exhausted would lose them.
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2")]);
    const delta = [entry("a", "1", "2"), entry("b", "1", "2")];
    settleFail(ledger, 1, ["a"], delta, "red");
    ledger.queue.length = 0;
    settleFail(ledger, 2, ["a"], delta, "red");
    const held = ledger.held_back[0];
    assert.equal(retryNotIsolatable(ledger), true);
    holdQueued(ledger);
    assert.deepEqual(ledger.held_back, [held]);
    assert.match(ledger.held_back[0].detail, /also moved b/);
  });

  it("holds a transitive name with its versions from the trial", () => {
    const ledger = newLedger([entry("a", "1", "2")]);
    const delta = [entry("a", "1", "2"), entry("transitive", "3", "4")];
    settleFail(ledger, 1, ["transitive"], delta, "red");
    ledger.queue.length = 0;
    settleFail(ledger, 2, ["transitive"], delta, "red");
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.from, h.to]), [["transitive", "3", "4"]]);
  });

  it("queues a subset's names one at a time when its delta failed before, instead of splitting it again", () => {
    // Audit fix moves a, b, c and d whichever half is asked for: splitting the
    // delta again would requeue the same failure until the budget ran out.
    const ledger = newLedger([]);
    const all = [entry("a", "1", "2"), entry("b", "1", "2"), entry("c", "1", "2"), entry("d", "1", "2")];
    settleFail(ledger, 1, ["a", "b", "c", "d"], all, "red");
    assert.deepEqual(ledger.queue, [["a", "b"], ["c", "d"]]);
    ledger.queue.length = 0;
    settleFail(ledger, 2, ["a", "b"], all, "red");
    assert.deepEqual(ledger.queue, [["a"], ["b"]]);
  });

  it("tries a co-mover it has not seen yet before holding the name", () => {
    const ledger = newLedger([]);
    settleFail(ledger, 3, ["a"], [entry("a", "1", "2"), entry("b", "1", "2")], "red");
    ledger.queue.length = 0;
    settleFail(ledger, 5, ["a"], [entry("a", "1", "2"), entry("b", "1", "2"), entry("c", "1", "2")], "red");
    assert.deepEqual(ledger.queue, [["c"], ["a"]]);
    assert.deepEqual(ledger.culprits, []);
  });

  it("records a culprit at its top-level copy when a nested copy moved too", () => {
    // lockDelta sorts by key, so the nested copy comes first; the repair agent
    // checks the re-apply at this path, and `npm update b` moves the top level.
    const ledger = newLedger([]);
    const nested = { path: "node_modules/a/node_modules/b", name: "b", from: "1", to: "1.1" };
    settleFail(ledger, 2, ["b"], [nested, entry("b", "1", "2")], "red");
    assert.equal(ledger.culprits[0].path, "node_modules/b");
    assert.equal(ledger.culprits[0].to, "2");
  });

  it("records every copy of a culprit the convicting trial moved", () => {
    // The repair agent checks all of them: the nested copy may be the one
    // that broke validation (Copilot on #22).
    const ledger = newLedger([]);
    const nested = { path: "node_modules/x/node_modules/b", name: "b", from: "1", to: "1.1" };
    settleFail(ledger, 2, ["b"], [nested, entry("b", "1", "2")], "red");
    assert.deepEqual(ledger.culprits[0].copies, [{ path: "node_modules/x/node_modules/b", from: "1", to: "1.1" }, copy("b", "1", "2")]);
  });

  // The trial installed a state that already validated green, so the
  // likeliest cause is a flaky validate, and a conviction would roll back and
  // file an issue for a package that did nothing.
  it("convicts nothing when the failing delta is empty: holds the subset as not-reproducible (fail-no-delta)", () => {
    const ledger = newLedger([entry("a", "1", "2"), entry("b", "1", "2")]);
    ledger.culprits.push({ ...entry("b", "1", "2"), reason: "validate-failed" });
    settleFail(ledger, 1, ["a", "b"], [], "red");
    assert.equal(ledger.culprits.length, 1);
    assert.deepEqual(ledger.held_back.map(({ name, reason }) => ({ name, reason })), [{ name: "a", reason: "not-reproducible" }]);
    assert.match(ledger.held_back[0].detail, /most likely a flaky validate/);
    assert.deepEqual(ledger.queue, []);
    assert.deepEqual(ledger.trials, [{ n: 1, requested: "a,b", delta: [], result: "fail-no-delta" }]);
  });
});

// The trial loop in miniature, for the co-mover rules (PERF-4728): drags[n] is
// what a trial of n moves besides n (npm audit fix) - a name, or {to, until}
// for a drag that stops once `until` is accepted - a delta fails when it holds
// a broken name, and terminal names are reverted out of it, as
// revertTerminalEntries does. pins[n] are the names n pins exactly (PERF-4830):
// npm update cannot move one of them past the pin of a package left at its old
// version, so it drops out of the delta, as @puppeteer/browsers does under the
// puppeteer-core that pins it; and reverting one to its old version while n
// stays moved is a lockfile npm ci refuses, which revertTerminalEntries raises
// as a RepairError naming the edge.
function simulate (drags, broken, queue, pins = {}) {
  const names = Object.keys(drags);
  const ledger = newLedger(names.map((n) => entry(n, "1", "2")));
  ledger.queue.push(...queue);
  const accepted = (n) => ledger.accepted.some((a) => a.name === n);
  const moves = (n, live) => {
    const seen = new Set([n]);
    const stack = [n];
    while (stack.length > 0) {
      for (const drag of drags[stack.pop()]) {
        const m = typeof drag === "string" ? drag : drag.to;
        if (typeof drag !== "string" && accepted(drag.until)) { continue; }
        if (live(m) && !seen.has(m)) { seen.add(m); stack.push(m); }
      }
    }
    return seen;
  };
  let trials = 0;
  do {
    while (ledger.queue.length > 0 && trials < 200) {
      const subset = pruneSubset(ledger, ledger.queue.shift());
      if (subset.length === 0) { continue; }
      trials += 1;
      const live = (m) => !isTerminal(ledger, m);
      // What npm moves, before the settled names are reverted: a held pinner
      // the subset drags along moves too, and only the revert puts it back.
      // An accepted pinner is at its new version, which pins the new one.
      const moved = new Set(subset.flatMap((n) => [...moves(n, (m) => !accepted(m))]));
      for (let stuck = true; stuck;) {
        stuck = false;
        for (const m of moved) {
          if (Object.keys(pins).some((q) => pins[q].includes(m) && !moved.has(q) && !accepted(q))) { moved.delete(m); stuck = true; }
        }
      }
      const delta = [...new Set(subset.flatMap((n) => [...moves(n, live)]))].filter((m) => live(m) && moved.has(m)).sort().map((n) => entry(n, "1", "2"));
      // An accepted partner stays at its new version; a held or convicted one
      // goes back to its old one.
      const reverted = (m) => isTerminal(ledger, m) && !accepted(m);
      const edges = delta.flatMap((d) => (pins[d.name] ?? []).filter(reverted).map((m) => `node_modules/${d.name} -> ${m}`));
      if (edges.length > 0) { settleRepairFailure(ledger, trials, subset, "pinned", edges); }
      else if (delta.some((d) => broken.includes(d.name))) { settleFail(ledger, trials, subset, delta, "red"); } else { settlePass(ledger, trials, subset, delta); }
    }
  } while (trials < 200 && retryNotIsolatable(ledger));
  // What a trial of `name` would move once everything settled is settled -
  // a hold is avoidable when that reaches no broken package.
  const settled = (m) => ledger.accepted.some((x) => x.name === m) || ledger.culprits.some((x) => x.name === m);
  return { ledger, trials, names, reachesBroken: (name) => [...moves(name, (m) => !settled(m))].some((m) => broken.includes(m)) };
}

const outcome = ({ ledger }) => ({
  culprits: ledger.culprits.map((c) => c.name),
  accepted: ledger.accepted.map((a) => a.name).sort(),
  notIsolatable: ledger.held_back.filter((h) => h.reason === "not-isolatable").map((h) => h.name)
});

describe("co-movers, run to the end (PERF-4728)", () => {
  it("a co-mover is tried alone before the name is held (Copilot on #22)", () => {
    // a brings b and t, b brings t, t alone breaks. t is found on its own, and
    // a and b are accepted once its moves are reverted out of theirs.
    const run = simulate({ a: ["b", "t"], b: ["t"], t: [] }, ["t"], [["a"], ["b"]]);
    assert.deepEqual(outcome(run), { culprits: ["t"], accepted: ["a", "b"], notIsolatable: [] });
  });

  it("a chain is settled one name at a time, nothing held", () => {
    // a brings b and c, b brings c, b breaks. Once c is accepted, b is tried
    // again and convicted alone.
    const run = simulate({ a: ["b", "c"], b: ["c"], c: [] }, ["b"], [["a"], ["b"]]);
    assert.deepEqual(outcome(run), { culprits: ["b"], accepted: ["a", "c"], notIsolatable: [] });
  });

  it("a pair that always moves together, a at fault: held first, then each settled alone", () => {
    // a is held while b is tried with a reverted out (b passes); retried with b
    // settled, a is a trial of a alone, and fails.
    const run = simulate({ a: ["b"], b: ["a"] }, ["a"], [["a"], ["b"]]);
    assert.deepEqual(outcome(run), { culprits: ["a"], accepted: ["b"], notIsolatable: [] });
  });

  it("the same pair with b at fault: a is never blamed, and b is convicted alone", () => {
    const run = simulate({ a: ["b"], b: ["a"] }, ["b"], [["a"], ["b"]]);
    assert.deepEqual(outcome(run), { culprits: ["b"], accepted: ["a"], notIsolatable: [] });
  });

  // PERF-4830: vitest and @vitest/coverage-v8 pin each other exactly, so
  // settling either half alone would revert the other out from under it.
  // `buckets` is each name's bucket, with the reason for a hold.
  const buckets = (run, names) => names.map((n) => {
    if (run.ledger.accepted.some((x) => x.name === n)) { return "accepted"; }
    if (run.ledger.culprits.some((x) => x.name === n)) { return "culprit"; }
    return run.ledger.held_back.find((x) => x.name === n).reason;
  });

  it("a pair that pins each other exactly is accepted together when it is innocent, even queued as singletons", () => {
    const run = simulate({ a: ["b"], b: ["a"] }, [], [["a"], ["b"]], { a: ["b"], b: ["a"] });
    assert.deepEqual(buckets(run, ["a", "b"]), ["accepted", "accepted"]);
  });

  it("a pair that pins each other exactly is held together when one of it breaks: neither blamed, neither accepted alone", () => {
    for (const broken of [["a"], ["b"]]) {
      const run = simulate({ a: ["b"], b: ["a"] }, broken, [["a"], ["b"]], { a: ["b"], b: ["a"] });
      assert.deepEqual(buckets(run, ["a", "b"]), ["not-isolatable", "not-isolatable"], `broken ${broken}`);
      assert.match(run.ledger.held_back.find((x) => x.name === "a").detail, /^coupling group: a, b - npm moves these only together/);
      assert.deepEqual(unaccountedNames(run.ledger, run.names), []);
    }
  });

  // PERF-5018's shape: puppeteer-core (a) pins @puppeteer/browsers (b)
  // exactly, and b cannot move under the old a, so b's own trial moves
  // nothing and holds it; a's trial then cannot revert it. The joint retry is
  // the one extra trial.
  it("a package that cannot move without the one pinning it is taken back and accepted with it, in one extra trial", () => {
    for (const queue of [[["b"], ["a"]], [["b"], ["a"], ["a", "b"]]]) {
      const run = simulate({ a: ["b"], b: [] }, [], queue, { a: ["b"] });
      assert.deepEqual(buckets(run, ["a", "b"]), ["accepted", "accepted"], JSON.stringify(queue));
      assert.equal(run.trials, 3, JSON.stringify(queue));
      assert.deepEqual(run.ledger.trials.map((t) => [t.requested, t.result]), [["b", "pass"], ["a", "lockfile-unrepairable"], ["a,b", "pass"]]);
    }
  });

  it("a package that cannot move without the one pinning it is never accepted or convicted apart from it, whichever of them breaks", () => {
    for (const broken of [["a"], ["b"]]) {
      const run = simulate({ a: ["b"], b: [] }, broken, [["b"], ["a"]], { a: ["b"] });
      assert.deepEqual(buckets(run, ["a", "b"]), ["not-isolatable", "not-isolatable"], `broken ${broken}`);
    }
  });

  // The realistic run: the bisect only starts because something failed.
  it("an innocent pinned pair is accepted and an unrelated culprit convicted, queued alone or dragged along by audit fix", () => {
    for (const [drags, queue] of [
      [{ a: ["b"], b: [], c: [] }, [["b"], ["a"], ["c"]]],
      [{ a: ["b"], b: [], c: [] }, [["b"], ["a", "c"]]],
      [{ a: ["b", "c"], b: [], c: [] }, [["b"], ["a"], ["c"]]],
      [{ a: ["b", "c"], b: [], c: [] }, [["b"], ["a"]]],
      [{ a: ["b"], b: ["a", "c"], c: [] }, [["b"], ["a"], ["c"]]]
    ]) {
      const run = simulate(drags, ["c"], queue, { a: ["b"] });
      assert.deepEqual(buckets(run, ["a", "b", "c"]), ["accepted", "accepted", "culprit"], JSON.stringify({ drags, queue }));
    }
    const peers = simulate({ a: ["b"], b: ["a"], c: [] }, ["c"], [["a"], ["b", "c"]], { a: ["b"], b: ["a"] });
    assert.deepEqual(buckets(peers, ["a", "b", "c"]), ["accepted", "accepted", "culprit"]);
  });

  it("does not take back a partner held for a reason that is evidence against it, or one already taken back once", () => {
    const ledger = newLedger([entry("p", "1", "2"), entry("t", "1", "2")]);
    ledger.held_back.push({ name: "t", reason: "curation-403", detail: "blocked by curation" });
    settleRepairFailure(ledger, 1, ["p"], "pinned", ["node_modules/p -> t"]);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["t", "curation-403"], ["p", "lockfile-unrepairable"]]);
    assert.deepEqual(ledger.queue, []);
    const again = newLedger([entry("p", "1", "2"), entry("t", "1", "2")]);
    again.held_back.push({ name: "t", reason: "not-reproducible" });
    again.pinRetried.add("t");
    settleRepairFailure(again, 1, ["p"], "pinned", ["node_modules/p -> t"]);
    assert.deepEqual(again.held_back.map((h) => [h.name, h.reason]), [["t", "not-reproducible"], ["p", "lockfile-unrepairable"]]);
  });

  it("puts a partner taken back for a joint trial back as it was when the budget runs out first", () => {
    const ledger = newLedger([entry("p", "1", "2"), entry("t", "1", "2")]);
    ledger.held_back.push({ name: "t", reason: "not-reproducible", detail: "nothing moved" });
    settleRepairFailure(ledger, 1, ["p"], "pinned", ["node_modules/p -> t"]);
    assert.deepEqual(ledger.queue, [["p", "t"]]);
    assert.deepEqual(ledger.held_back, []);
    holdQueued(ledger);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["t", "not-reproducible"], ["p", "budget-exhausted"]]);
  });

  it("over many random drag graphs with exact pins: it ends, no healthy package is convicted, no broken one accepted, every name lands in a bucket, and a package is never accepted without what it pins", () => {
    let seed = 11;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 3000; i += 1) {
      const names = ["a", "b", "c", "d"].slice(0, 2 + Math.floor(random() * 3));
      // Each name pinned by one package at most: with two pinners at different
      // versions npm nests a copy, which a model with one node per name cannot
      // say. Mutual pins, like vitest's, are drawn.
      const pinner = Object.fromEntries(names.map((m) => [m, random() < 0.4 ? names.filter((n) => n !== m)[Math.floor(random() * (names.length - 1))] : null]));
      const pins = Object.fromEntries(names.map((n) => [n, names.filter((m) => pinner[m] === n)]));
      // A pin is a dependency, so moving the pinner moves what it pins.
      const drags = Object.fromEntries(names.map((n) => [n, uniqueSorted([...pins[n], ...names.filter((m) => m !== n && random() < 0.2)])]));
      const broken = names.filter(() => random() < 0.3);
      const shuffled = [...names].sort(() => random() - 0.5);
      const queue = random() < 0.5 ? splitIntoTwo(shuffled).filter((half) => half.length > 0) : shuffled.map((n) => [n]);
      const run = simulate(drags, broken, queue, pins);
      const label = JSON.stringify({ drags, pins, broken, queue });
      const accepted = (n) => run.ledger.accepted.some((x) => x.name === n);
      assert.ok(run.trials < 200, `no end: ${label}`);
      for (const c of run.ledger.culprits) { assert.ok(broken.includes(c.name), `healthy ${c.name} convicted: ${label}`); }
      for (const b of broken) { assert.ok(!accepted(b), `broken ${b} accepted: ${label}`); }
      assert.deepEqual(unaccountedNames(run.ledger, run.names), [], `a name in no bucket: ${label}`);
      for (const q of names.filter(accepted)) {
        for (const m of pins[q]) { assert.ok(accepted(m), `${q} accepted without ${m}, which it pins: ${label}`); }
      }
    }
  });

  it("a one-way drag whose co-mover comes up late: the dragging name is not left held", () => {
    // a brings b, b breaks, and an earlier entry prunes to [a] before [b] is
    // tried alone. a may be held then, but its retry is a alone, which passes.
    const run = simulate({ a: ["b"], b: [], c: [] }, ["b"], [["c"], ["a"], ["a", "c"], ["b"]]);
    assert.deepEqual(outcome(run), { culprits: ["b"], accepted: ["a", "c"], notIsolatable: [] });
  });

  it("a drag that stops once another package is accepted does not hold anything (Copilot on #22)", () => {
    // b brings a only until c is accepted; b breaks. After c passes, b fails
    // on its own and is convicted; a is accepted.
    const run = simulate({ a: ["b"], b: [{ to: "a", until: "c" }], c: [] }, ["b"], [["a"], ["b"], ["c"]]);
    assert.deepEqual(outcome(run), { culprits: ["b"], accepted: ["a", "c"], notIsolatable: [] });
  });

  it("over many random drag graphs, some changing as packages are accepted: it ends, every culprit is broken, no broken package is accepted, every name lands in a bucket, and no hold was avoidable", () => {
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 3000; i += 1) {
      const names = ["a", "b", "c", "d"].slice(0, 2 + Math.floor(random() * 3));
      const drags = Object.fromEntries(names.map((n) => [n, names.filter((m) => m !== n && random() < 0.35).map((m) => {
        const until = names.find((u) => u !== n && u !== m && random() < 0.3);
        return until ? { to: m, until } : m;
      })]));
      const broken = names.filter(() => random() < 0.3);
      // Half from main()'s starting queue - the changed set split in two -
      // half from single names in a random order.
      const shuffled = [...names].sort(() => random() - 0.5);
      const queue = random() < 0.5 ? splitIntoTwo(shuffled).filter((half) => half.length > 0) : shuffled.map((n) => [n]);
      const run = simulate(drags, broken, queue);
      const label = JSON.stringify({ drags, broken, queue });
      assert.ok(run.trials < 200, `no end: ${label}`);
      for (const c of run.ledger.culprits) { assert.ok(broken.includes(c.name), `healthy ${c.name} convicted: ${label}`); }
      for (const b of broken) { assert.ok(!run.ledger.accepted.some((a) => a.name === b), `broken ${b} accepted: ${label}`); }
      assert.deepEqual(unaccountedNames(run.ledger, run.names), [], `a name in no bucket: ${label}`);
      for (const h of run.ledger.held_back.filter((x) => x.reason === "not-isolatable")) {
        assert.ok(run.reachesBroken(h.name), `${h.name} held although alone it reaches nothing broken: ${label}`);
      }
    }
  });
});

describe("I3: every changed name ends in exactly one bucket", () => {
  it("holds requested names a passing trial could not move", () => {
    const ledger = newLedger([]);
    settlePass(ledger, 1, ["a", "b"], [entry("a", "1", "2")]);
    assert.deepEqual(unaccountedNames(ledger, ["a", "b"]), []);
    assert.equal(ledger.held_back[0].reason, "not-reproducible");
  });

  it("holds requested names a failing trial could not attribute", () => {
    const ledger = newLedger([]);
    settleFail(ledger, 1, ["a", "b"], [entry("a", "1", "2")], "");
    assert.deepEqual(unaccountedNames(ledger, ["a", "b"]), []);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["b", "not-reproducible"]]);
  });

  it("requeues a first timeout and holds a second", () => {
    const ledger = newLedger([]);
    settleTimeout(ledger, 1, ["a", "b"]);
    assert.deepEqual(ledger.queue, [["a", "b"]]);
    ledger.queue.shift();
    settleTimeout(ledger, 2, ["a", "b"]);
    assert.deepEqual(ledger.queue, []);
    assert.deepEqual(ledger.held_back.map((h) => h.reason), ["validate-timeout", "validate-timeout"]);
  });

  it("holds whatever is still queued when the budget runs out", () => {
    const ledger = newLedger([]);
    ledger.culprits.push({ name: "a" });
    ledger.queue.push(["a", "b"], ["c"]);
    holdQueued(ledger);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["b", "budget-exhausted"], ["c", "budget-exhausted"]]);
  });

  it("moves the accepted set to held_back when it fails final validation", () => {
    const ledger = newLedger([]);
    ledger.accepted.push(entry("a", "1", "2"), entry("b", "1", "2"));
    holdAcceptedAtFinalize(ledger);
    assert.deepEqual(ledger.accepted, []);
    assert.deepEqual(ledger.held_back.map((h) => [h.name, h.reason]), [["a", "validate-failed-at-finalize"], ["b", "validate-failed-at-finalize"]]);
  });

  it("names whatever never reached a bucket", () => {
    const ledger = newLedger([]);
    ledger.accepted.push(entry("a", "1", "2"));
    assert.deepEqual(unaccountedNames(ledger, ["a", "b"]), ["b"]);
  });
});

describe("buildReport", () => {
  it("keeps the report schema the repair procedure reads", () => {
    const ledger = newLedger([]);
    ledger.queue.push(["x", "y"]);
    const report = buildReport({ outcome: "budget-exhausted", ledger, finalValidated: "pass", finalLog: "ok\n", budgetSeconds: 3600, usedSeconds: 12, trialsRun: 3, baseRef: "origin/master", baseSha: "abc", baselineCleared: [] });
    assert.deepEqual(Object.keys(report), ["schema", "outcome", "baseline", "accepted", "culprits", "held_back", "trials", "final", "budget", "granularity_note"]);
    assert.deepEqual(report.baseline, { ref: "origin/master", sha: "abc", cleared: [] });
    assert.deepEqual(report.final, { validated: "pass", log_excerpt: "ok" });
    assert.deepEqual(report.budget, { limit_seconds: 3600, used_seconds: 12, exhausted: true, trials_run: 3, queue_remaining: [["x", "y"]] });
  });
});

describe("parseArgs", () => {
  it("defaults the base to HEAD and the validate timeout to a quarter of the budget, at least 300 s", () => {
    assert.deepEqual(parseArgs(["--validate", "npm test", "--report", "r.json"]),
      { validate: "npm test", report: "r.json", base: "HEAD", budgetSeconds: 3600, validateTimeout: 900 });
    assert.equal(parseArgs(["--validate", "v", "--report", "r", "--budget-seconds", "600"]).validateTimeout, 300);
    assert.equal(parseArgs(["--validate", "v", "--report", "r", "--validate-timeout", "5"]).validateTimeout, 5);
  });

  it("refuses what it cannot use", () => {
    assert.equal(parseArgs(["--exclude", "x"]).error, "unknown argument: --exclude");
    assert.equal(parseArgs(["--report", "r"]).error, "--validate is required");
    assert.equal(parseArgs(["--validate", "v"]).error, "--report is required");
    assert.equal(parseArgs(["--validate", "v", "--report", "r", "--base", ""]).error, "--base needs a git ref");
    assert.equal(parseArgs(["--validate", "v", "--report", "r", "--budget-seconds", "1h"]).error, "--budget-seconds needs a whole number of seconds");
  });

  it("reads a flag given last with no value as missing, not as a hang", () => {
    assert.equal(parseArgs(["--report", "r", "--validate"]).error, "--validate is required");
  });
});

// --- lockfile repair, over many random graphs ---------------------------------
//
// The named revertTerminalEntries tests above are cases somebody thought of;
// three review rounds each found one nobody had. These generate accepted and
// trial lockfiles the way npm would lay them out, revert a random settled
// subset, and check what any repaired lockfile must satisfy. The oracle here
// is deliberately its own code: it shares only Node's resolution
// (resolutionCandidates/resolveIn) with the repair it is checking.

function lcg (seed) {
  let state = seed;
  return () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
}

const pick = (random, items) => items[Math.floor(random() * items.length)];

// About a dozen packages with two or three versions each. A version is an
// id ("p3@2" or "p3@2g"); a "g" id is the same version from a git commit, so
// "same version, other source" turns up too. Dependencies point mostly at
// later names, so the graph is mostly a DAG, with the odd cycle.
function randomRegistry (random) {
  const names = Array.from({ length: 8 + Math.floor(random() * 5) }, (_, i) => `p${i}`);
  const registry = {};
  names.forEach((name, i) => {
    const ids = ["1", "2", ...(random() < 0.4 ? ["3"] : []), ...(random() < 0.2 ? ["2g"] : [])];
    for (const id of ids) {
      const deps = {}; const optional = {}; const peers = {}; const peerMeta = {};
      for (const [j, other] of names.entries()) {
        if (other === name) { continue; }
        const later = j > i;
        const roll = random();
        if (later && roll < 0.22) { deps[other] = null; }
        else if (later && roll < 0.26) { optional[other] = null; }
        else if (later && roll < 0.32) { peers[other] = null; if (random() < 0.4) { peerMeta[other] = { optional: true }; } }
        else if (!later && roll < 0.02) { deps[other] = null; }
      }
      registry[`${name}@${id}`] = { name, id, deps, optional, peers, peerMeta };
    }
  });
  // Each dependency pins one of the target's versions, so installs are exact.
  for (const spec of Object.values(registry)) {
    for (const section of [spec.deps, spec.optional, spec.peers]) {
      for (const other of Object.keys(section)) {
        section[other] = pick(random, Object.keys(registry).filter((key) => key.startsWith(`${other}@`))).split("@")[1];
      }
    }
  }
  return { names, registry };
}

function lockEntry (spec) {
  const version = `${spec.id.replace("g", "")}.0.0`;
  const resolved = spec.id.endsWith("g")
    ? `git+ssh://git@github.com/o/${spec.name}.git#${spec.id}`
    : `https://registry/${spec.name}/-/${spec.name}-${version}.tgz`;
  const entry = { version, resolved };
  const section = (pins) => Object.fromEntries(Object.keys(pins).map((name) => [name, `=${pins[name]}`]));
  if (Object.keys(spec.deps).length > 0) { entry.dependencies = section(spec.deps); }
  if (Object.keys(spec.optional).length > 0) { entry.optionalDependencies = section(spec.optional); }
  if (Object.keys(spec.peers).length > 0) { entry.peerDependencies = Object.fromEntries(Object.keys(spec.peers).map((name) => [name, "*"])); }
  if (Object.keys(spec.peerMeta).length > 0) { entry.peerDependenciesMeta = spec.peerMeta; }
  return entry;
}

// npm's layout, small: each dependency goes as far up as it can - the
// outermost free key before the nearest one already taken - unless that
// would shadow what something already placed below it resolves to. A peer
// is placed from the dependent's parent, never under the dependent. An
// optional peer is only used when something else installs it. Returns null
// when it cannot lay the graph out (a peer conflict), so the caller can draw
// another.
function installRandom (registry, rootPins, rootDevPins) {
  const packages = { "": { name: "fixture", version: "1.0.0" } };
  // The root declares ranges, the same in every install: a bisect moves the
  // lockfile only, never package.json.
  if (Object.keys(rootPins).length > 0) { packages[""].dependencies = Object.fromEntries(Object.keys(rootPins).map((n) => [n, "*"])); }
  if (Object.keys(rootDevPins).length > 0) { packages[""].devDependencies = Object.fromEntries(Object.keys(rootDevPins).map((n) => [n, "*"])); }
  const idAt = { "": "root" };
  const edges = [];   // [from, name, id, kind]
  const work = [
    ...Object.entries(rootPins).map(([name, id]) => ["", name, id, "dep"]),
    ...Object.entries(rootDevPins).map(([name, id]) => ["", name, id, "dep"])
  ];
  const shadows = (key, name) => {
    const dir = key.slice(0, -`node_modules/${name}`.length);
    return edges.some(([from, edgeName]) => edgeName === name && (dir === "" || from === dir.slice(0, -1) || from.startsWith(dir))
      && resolveIn(packages, from, name) !== null && resolveIn(packages, from, name).length < key.length);
  };
  while (work.length > 0) {
    const [at, name, id, kind] = work.shift();
    const spec = registry[`${name}@${id}`];
    const existing = resolveIn(packages, at, name);
    if (existing !== null && idAt[existing] === id) { edges.push([at, name, id, kind]); continue; }
    // A peer range is broad (eslint >=9): whatever version is there serves.
    if (kind !== "dep" && existing !== null) { edges.push([at, name, null, kind]); continue; }
    if (kind === "optional-peer") { continue; }
    const candidates = resolutionCandidates(at, name).slice(kind === "peer" ? 1 : 0);
    const free = [];
    for (const key of candidates) { if (Object.hasOwn(packages, key)) { break; } free.push(key); }
    const key = free.toReversed().find((candidate) => !shadows(candidate, name));
    // A cycle between differing versions would nest forever; npm dedupes
    // those, this just draws again.
    if (key === undefined || key.split("node_modules/").length > 6 || Object.keys(packages).length > 200) { return null; }
    packages[key] = lockEntry(spec);
    idAt[key] = id;
    edges.push([at, name, id, kind]);
    for (const [dep, depId] of Object.entries(spec.deps)) { work.push([key, dep, depId, "dep"]); }
    for (const [dep, depId] of Object.entries(spec.optional)) { work.push([key, dep, depId, "dep"]); }
    for (const [dep, depId] of Object.entries(spec.peers)) { work.push([key, dep, depId, spec.peerMeta[dep] ? "optional-peer" : "peer"]); }
  }
  // An optional peer placed by something later still has to resolve to the
  // pinned version, and every edge must resolve where it was placed.
  for (const [from, name, id] of edges) {
    const key = resolveIn(packages, from, name);
    if (key === null || (id !== null && idAt[key] !== id)) { return null; }
  }
  const parsed = { name: "fixture", lockfileVersion: 3, packages };
  recomputeFlags(parsed);
  return parsed;
}

const stats = { layout: 0, nothingSettled: 0 };

function randomRepairScenario (seed) {
  const random = lcg(seed);
  const { names, registry } = randomRegistry(random);
  const ids = (name) => Object.keys(registry).filter((key) => key.startsWith(`${name}@`)).map((key) => key.split("@")[1]);
  const rootNames = names.filter(() => random() < 0.45);
  const devNames = names.filter((name) => !rootNames.includes(name) && random() < 0.15);
  const pins = (list) => Object.fromEntries(list.map((name) => [name, pick(random, ids(name))]));
  const acceptedPins = pins(rootNames);
  const acceptedDev = pins(devNames);
  // The trial: the same root dependencies, some resolved to another version.
  const trialPins = Object.fromEntries(Object.entries(acceptedPins).map(([name, id]) => [name, random() < 0.5 ? pick(random, ids(name)) : id]));
  const trialDev = Object.fromEntries(Object.entries(acceptedDev).map(([name, id]) => [name, random() < 0.3 ? pick(random, ids(name)) : id]));
  const accepted = installRandom(registry, acceptedPins, acceptedDev);
  const current = installRandom(registry, trialPins, trialDev);
  if (accepted === null || current === null) { stats.layout += 1; return null; }
  const moved = deltaNames(lockDelta(accepted, current));
  const terminal = moved.filter(() => random() < 0.5);
  if (terminal.length === 0) { stats.nothingSettled += 1; return null; }
  return { accepted, current, terminal, trialRoot: Object.keys(trialPins) };
}

const nameOf = (key) => key.split("node_modules/").at(-1);
const sameSource = (a, b) => a !== undefined && b !== undefined && a.version === b.version && a.resolved === b.resolved;

function reachableFromRoot (packages) {
  const reached = new Set();
  const work = [""];
  while (work.length > 0) {
    const key = work.pop();
    if (reached.has(key) || !Object.hasOwn(packages, key)) { continue; }
    reached.add(key);
    const entry = packages[key];
    for (const section of ["dependencies", "optionalDependencies", "peerDependencies", ...(key === "" ? ["devDependencies"] : [])]) {
      for (const name of Object.keys(entry[section] ?? {})) {
        const to = resolveIn(packages, key, name);
        if (to !== null) { work.push(to); }
      }
    }
  }
  return reached;
}

// What npm would omit with these flags, for each --omit combination.
function omitted (entry, omit) {
  return Boolean((entry.dev && omit.dev) || (entry.optional && omit.optional)
    || (entry.devOptional && omit.dev && omit.optional) || (entry.peer && omit.peer));
}

// Every violation, as text; empty when the repaired lockfile is sound.
function repairViolations ({ accepted, current, terminal, trialRoot }, repaired, result) {
  const problems = [];
  const acc = accepted.packages;
  const now = repaired.packages;
  const reached = reachableFromRoot(now);
  for (const key of reached) {
    const entry = now[key];
    // 1. npm ci's "Missing: <name> from lock file".
    for (const name of Object.keys(entry.dependencies ?? {})) {
      if (resolveIn(now, key, name) === null) { problems.push(`missing: ${key || "(root)"} -> ${name}`); }
    }
    for (const name of Object.keys(entry.peerDependencies ?? {})) {
      if (!entry.peerDependenciesMeta?.[name]?.optional && resolveIn(now, key, name) === null) { problems.push(`missing peer: ${key} -> ${name}`); }
    }
  }
  for (const [key, entry] of Object.entries(now)) {
    if (key.includes("/node_modules/") && !Object.hasOwn(now, key.slice(0, key.lastIndexOf("/node_modules/")))) {
      problems.push(`orphaned nested key: ${key}`);
    }
    // The repair may leave alone what the trial had unreachable, but should
    // not add something nothing needs.
    if (key !== "" && !reached.has(key) && !sameSource(current.packages[key], entry)) { problems.push(`unreachable entry added: ${key}`); }
  }
  // 2. Settled packages stay as accepted, and are not in the delta.
  for (const [key, entry] of Object.entries(now)) {
    if (key === "" || !terminal.includes(nameOf(key))) { continue; }
    if (!Object.entries(acc).some(([other, value]) => other !== "" && nameOf(other) === nameOf(key) && sameSource(value, entry))) {
      problems.push(`settled ${nameOf(key)} at ${key} is ${entry.version}, which the accepted lockfile never had`);
    }
  }
  for (const entry of result.delta) { if (terminal.includes(entry.name)) { problems.push(`settled ${entry.name} in the delta`); } }
  // 3. A reverted package's own edges see what the accepted lockfile gave it,
  // or something in the range it declares.
  for (const key of Object.keys(acc)) {
    if (key === "" || !terminal.includes(nameOf(key)) || !sameSource(now[key], acc[key]) || !reached.has(key)) { continue; }
    for (const name of Object.keys(acc[key].dependencies ?? {})) {
      const want = resolveIn(acc, key, name);
      const have = resolveIn(now, key, name);
      // In range of what it declares is as good: npm would not nest a copy
      // beside what the subset moved there within it.
      const declared = acc[key].dependencies[name];
      const inRange = have !== null && npmInternals.semver !== undefined && npmRange(now[have].version, declared);
      if (want !== null && (have === null || !(sameSource(now[have], acc[want]) || inRange))) {
        problems.push(`reverted ${key} -> ${name} resolves to ${have === null ? "nothing" : now[have].version}, accepted had ${acc[want].version}`);
      }
    }
  }
  // 4. What the subset moved at the root stays moved, and nothing is invented.
  for (const name of trialRoot) {
    const key = `node_modules/${name}`;
    if (terminal.includes(name) || !Object.hasOwn(current.packages, key) || sameSource(current.packages[key], acc[key])) { continue; }
    if (!sameSource(now[key], current.packages[key])) { problems.push(`the subset's ${name} ${current.packages[key].version} was undone to ${now[key]?.version ?? "nothing"}`); }
  }
  for (const [key, entry] of Object.entries(now)) {
    if (key === "") { continue; }
    const known = [acc, current.packages].some((source) => Object.entries(source).some(([other, value]) => other !== "" && nameOf(other) === nameOf(key) && sameSource(value, entry)));
    if (!known) { problems.push(`invented ${nameOf(key)} ${entry.version} at ${key}`); }
  }
  // 5. No reachable entry is omitted where an exact recompute would install it.
  const exact = structuredClone(repaired);
  recomputeFlags(exact);
  for (const key of reached) {
    if (key === "") { continue; }
    for (let bits = 1; bits < 8; bits++) {
      const omit = { dev: (bits & 1) !== 0, optional: (bits & 2) !== 0, peer: (bits & 4) !== 0 };
      if (omitted(now[key], omit) && !omitted(exact.packages[key], omit)) {
        problems.push(`${key} would be skipped by --omit=${Object.keys(omit).filter((k) => omit[k]).join(",")}`);
        break;
      }
    }
  }
  return problems;
}

function runRepair (scenario) {
  const ledger = newLedger([]);
  for (const name of scenario.terminal) { ledger.held_back.push({ name }); }
  const repaired = structuredClone(scenario.current);
  const accepted = structuredClone(scenario.accepted);
  try {
    const result = revertTerminalEntries(ledger, repaired, accepted, lockDelta(accepted, repaired));
    return { repaired, result };
  } catch (error) {
    if (error instanceof RepairError) { return { repaired, error }; }
    throw error;
  }
}

// Over SEEDS scenarios: every violation by kind, each with its smallest seed.
// 7. A refusal is only right when nothing accepted could stand in: every edge
// it names comes from an install the accepted lockfile never had - a version
// the subset brought in - or is a peer, which is never nested.
function unjustifiedRefusal ({ accepted, current }, error) {
  if (!Array.isArray(error.edges) || error.edges.length === 0) { return [`RepairError with no edges: ${error.message}`]; }
  return error.edges.flatMap((edge) => {
    const [from, name] = edge.split(" -> ");
    const key = from === "(root)" ? "" : from;
    const entry = current.packages[key];
    // A peer is never nested, so one out of range - on the trial's entry or
    // the accepted one the revert put back at this key - is justified.
    if ([entry, accepted.packages[key]].some((candidate) => candidate?.peerDependencies?.[name] !== undefined)) { return []; }
    const accounted = Object.entries(accepted.packages).some(([other, value]) => other !== "" && nameOf(other) === nameOf(key) && sameSource(value, entry));
    return accounted ? [`refused ${edge}, though the accepted lockfile has ${nameOf(key)} ${entry?.version}`] : [];
  });
}

function sweepRepair (seeds) {
  const failures = new Map();
  let usable = 0;
  let refused = 0;
  for (let seed = 1; seed <= seeds; seed += 1) {
    const scenario = randomRepairScenario(seed);
    if (scenario === null) { continue; }
    usable += 1;
    const { repaired, result, error } = runRepair(scenario);
    const problems = error === undefined ? repairViolations(scenario, repaired, result) : unjustifiedRefusal(scenario, error);
    if (error !== undefined) { refused += 1; }
    const again = runRepair(scenario);
    if (JSON.stringify(again.repaired) !== JSON.stringify(repaired)) { problems.push("not deterministic"); }
    for (const problem of problems) {
      const kind = problem.split(":")[0].replace(/ (p\d+|node_modules\/\S+).*$/, "");
      const size = Object.keys(scenario.current.packages).length;
      const known = failures.get(kind);
      if (known === undefined || size < known.size) { failures.set(kind, { seed, size, problem, count: (known?.count ?? 0) + 1 }); }
      else { known.count += 1; }
    }
  }
  return { usable, refused, failures };
}

// --- the same, checked by npm itself -------------------------------------------
//
// Every review round still found a place where the repair's model of npm was
// wrong, and the sweep above could not: its oracle resolves with the repair's
// own resolveIn, and it draws only exact pins. So this one draws ranges (an
// exact version or ^major, deduplicated the way npm does), workspaces and
// legacy-peer-deps installs, and asks npm's own Arborist - bundled with every
// npm, so nothing is added to this repo - what is missing or out of range in
// the repaired lockfile, and where each edge resolves. Arborist reads a
// lockfile offline (loadVirtual), the same way npm ci does before it installs.

const npmInternals = (() => {
  try {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const load = createRequire(import.meta.url);
    return {
      Arborist: load(join(root, "npm", "node_modules", "@npmcli", "arborist")),
      semver: load(join(root, "npm", "node_modules", "semver"))
    };
  } catch (error) {
    return { unavailable: `npm's bundled Arborist and semver could not be loaded: ${error.message}` };
  }
})();
// Without npm these skip locally; in CI their absence fails the test instead.
const needsNpm = npmInternals.unavailable === undefined || process.env.CI ? {} : { skip: npmInternals.unavailable };
const npmRange = (version, range) => npmInternals.semver.satisfies(version, range);

// Node's lookup from `at`, written out again here rather than borrowed from
// the code under test: the package's own node_modules, then each enclosing
// package's, then the root's. A workspace's enclosing package is the root.
function npmCandidates (at, name) {
  const candidates = [];
  let dir = at;
  for (;;) {
    candidates.push(dir === "" ? `node_modules/${name}` : `${dir}/node_modules/${name}`);
    if (dir === "") { return candidates; }
    const cut = dir.lastIndexOf("/node_modules/");
    dir = cut >= 0 ? dir.slice(0, cut) : "";
  }
}

const npmResolve = (packages, at, name) => npmCandidates(at, name).find((key) => Object.hasOwn(packages, key)) ?? null;

// Packages with versions 1.0.0, 1.1.0, 2.0.0 and sometimes 3.0.0, and the odd
// 1.1.0 from a git commit. Each dependency declares a range - exact, or
// ^major - and names the version npm would pick for it when nothing in range
// is there already.
function rangedRegistry (random) {
  const names = Array.from({ length: 8 + Math.floor(random() * 5) }, (_, i) => `p${i}`);
  const ids = {};
  for (const name of names) {
    ids[name] = ["1.0.0", "1.1.0", "2.0.0", ...(random() < 0.4 ? ["3.0.0"] : []), ...(random() < 0.2 ? ["1.1.0g"] : [])];
  }
  const want = (other, peer) => {
    const id = pick(random, ids[other]);
    const version = id.replace("g", "");
    const range = peer ? (random() < 0.5 ? `^${version.split(".")[0]}.0.0` : "*") : (random() < 0.5 ? version : `^${version.split(".")[0]}.0.0`);
    return { id, range };
  };
  const registry = {};
  names.forEach((name, i) => {
    for (const id of ids[name]) {
      const deps = {}; const optional = {}; const peers = {}; const peerMeta = {};
      for (const [j, other] of names.entries()) {
        if (other === name) { continue; }
        const later = j > i;
        const roll = random();
        if (later && roll < 0.22) { deps[other] = want(other, false); }
        else if (later && roll < 0.26) { optional[other] = want(other, false); }
        else if (later && roll < 0.32) { peers[other] = want(other, true); if (random() < 0.4) { peerMeta[other] = { optional: true }; } }
        else if (!later && roll < 0.02) { deps[other] = want(other, false); }
      }
      registry[`${name}@${id}`] = { name, id, deps, optional, peers, peerMeta };
    }
  });
  return { names, ids, registry };
}

function rangedEntry (spec) {
  const version = spec.id.replace("g", "");
  const resolved = spec.id.endsWith("g")
    ? `git+ssh://git@github.com/o/${spec.name}.git#${spec.id}`
    : `https://registry/${spec.name}/-/${spec.name}-${version}.tgz`;
  const entry = { version, resolved };
  const section = (wants) => Object.fromEntries(Object.entries(wants).map(([name, { range }]) => [name, range]));
  if (Object.keys(spec.deps).length > 0) { entry.dependencies = section(spec.deps); }
  if (Object.keys(spec.optional).length > 0) { entry.optionalDependencies = section(spec.optional); }
  if (Object.keys(spec.peers).length > 0) { entry.peerDependencies = section(spec.peers); }
  if (Object.keys(spec.peerMeta).length > 0) { entry.peerDependenciesMeta = spec.peerMeta; }
  return entry;
}

// npm's layout with ranges: a dependency something in range already serves
// is deduplicated onto it; otherwise its version goes as far up as it can, as
// installRandom places it. A peer out of range is a conflict npm refuses
// (null: draw again), unless peers are not installed at all
// (legacy-peer-deps). The root pins exact versions, so the trial can move
// them; a workspace declares ranges, the same in every install.
function installRanged (registry, rootPins, rootDevPins, { workspace, legacyPeers }) {
  const packages = { "": { name: "fixture", version: "1.0.0" } };
  if (Object.keys(rootPins).length > 0) { packages[""].dependencies = Object.fromEntries(Object.keys(rootPins).map((n) => [n, "*"])); }
  if (Object.keys(rootDevPins).length > 0) { packages[""].devDependencies = Object.fromEntries(Object.keys(rootDevPins).map((n) => [n, "*"])); }
  const work = [
    ...Object.entries(rootPins).map(([name, id]) => ["", name, { id, range: null }, "dep"]),
    ...Object.entries(rootDevPins).map(([name, id]) => ["", name, { id, range: null }, "dep"])
  ];
  if (workspace !== null) {
    packages[""].workspaces = ["packages/a/app"];
    packages["node_modules/app"] = { resolved: "packages/a/app", link: true };
    packages["packages/a/app"] = { name: "app", version: "1.0.0", dependencies: Object.fromEntries(Object.entries(workspace).map(([name, { range }]) => [name, range])) };
    work.push(...Object.entries(workspace).map(([name, wanted]) => ["packages/a/app", name, wanted, "dep"]));
  }
  const idAt = {};
  const edges = [];   // [from, name, wanted, kind]
  const fits = (key, { id, range }) => key !== null && (range === null ? idAt[key] === id : npmRange(packages[key].version, range));
  const shadows = (key, name) => {
    const dir = key.slice(0, -`node_modules/${name}`.length);
    return edges.some(([from, edgeName]) => edgeName === name && (dir === "" || from === dir.slice(0, -1) || from.startsWith(dir))
      && npmResolve(packages, from, name) !== null && npmResolve(packages, from, name).length < key.length);
  };
  while (work.length > 0) {
    const [at, name, wanted, kind] = work.shift();
    if (kind !== "dep" && legacyPeers) { continue; }
    const existing = npmResolve(packages, at, name);
    if (fits(existing, wanted)) { edges.push([at, name, wanted, kind]); continue; }
    if (kind !== "dep" && existing !== null) { return null; }
    if (kind === "optional-peer") { edges.push([at, name, wanted, kind]); continue; }
    const candidates = npmCandidates(at, name).slice(kind === "peer" ? 1 : 0);
    const free = [];
    for (const key of candidates) { if (Object.hasOwn(packages, key)) { break; } free.push(key); }
    const key = free.toReversed().find((candidate) => !shadows(candidate, name));
    if (key === undefined || key.split("node_modules/").length > 6 || Object.keys(packages).length > 200) { return null; }
    const spec = registry[`${name}@${wanted.id}`];
    packages[key] = rangedEntry(spec);
    idAt[key] = wanted.id;
    edges.push([at, name, wanted, kind]);
    for (const [dep, depWant] of Object.entries(spec.deps)) { work.push([key, dep, depWant, "dep"]); }
    for (const [dep, depWant] of Object.entries(spec.optional)) { work.push([key, dep, depWant, "dep"]); }
    for (const [dep, depWant] of Object.entries(spec.peers)) { work.push([key, dep, depWant, spec.peerMeta[dep] ? "optional-peer" : "peer"]); }
  }
  // Placing something later can shadow what an earlier edge resolved to.
  for (const [from, name, wanted, kind] of edges) {
    const key = npmResolve(packages, from, name);
    if (key === null ? kind !== "optional-peer" : !fits(key, wanted)) { return null; }
  }
  const parsed = { name: "fixture", lockfileVersion: 3, packages };
  recomputeFlags(parsed);
  return parsed;
}

const rangedStats = { layout: 0, nothingSettled: 0 };

function rangedRepairScenario (seed) {
  const random = lcg(seed);
  const { names, ids, registry } = rangedRegistry(random);
  const rootNames = names.filter(() => random() < 0.45);
  const devNames = names.filter((name) => !rootNames.includes(name) && random() < 0.15);
  const pins = (list) => Object.fromEntries(list.map((name) => [name, pick(random, ids[name])]));
  const acceptedPins = pins(rootNames);
  const acceptedDev = pins(devNames);
  const trialPins = Object.fromEntries(Object.entries(acceptedPins).map(([name, id]) => [name, random() < 0.5 ? pick(random, ids[name]) : id]));
  const trialDev = Object.fromEntries(Object.entries(acceptedDev).map(([name, id]) => [name, random() < 0.3 ? pick(random, ids[name]) : id]));
  const workspace = random() < 0.15
    ? Object.fromEntries(names.filter(() => random() < 0.2).map((name) => {
      const id = pick(random, ids[name]);
      return [name, { id, range: `^${id.split(".")[0]}.0.0` }];
    }))
    : null;
  const legacyPeers = random() < 0.1;
  const accepted = installRanged(registry, acceptedPins, acceptedDev, { workspace, legacyPeers });
  const current = installRanged(registry, trialPins, trialDev, { workspace, legacyPeers });
  if (accepted === null || current === null) { rangedStats.layout += 1; return null; }
  const moved = deltaNames(lockDelta(accepted, current));
  const terminal = moved.filter(() => random() < 0.5);
  if (terminal.length === 0) { rangedStats.nothingSettled += 1; return null; }
  return { accepted, current, terminal, trialRoot: Object.keys(trialPins), workspace: workspace !== null, legacyPeers };
}

const arboristDirs = [];
after(() => { for (const dir of arboristDirs) { rmSync(dir, { recursive: true, force: true }); } });

// What npm ci sees in this lockfile: every edge from a package it would
// install that is missing (unless optional) or out of range, and where each
// edge resolves.
async function arboristView (parsed) {
  const dir = mkdtempSync(join(tmpdir(), "dep-bisect-arborist-"));
  arboristDirs.push(dir);
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify(parsed));
  writeFileSync(join(dir, "package.json"), JSON.stringify(parsed.packages[""]));
  for (const [key, value] of Object.entries(parsed.packages)) {
    if (key === "" || key.includes("node_modules/") || key.startsWith("..")) { continue; }
    mkdirSync(join(dir, key), { recursive: true });
    writeFileSync(join(dir, key, "package.json"), JSON.stringify(value));
  }
  const tree = await new npmInternals.Arborist({ path: dir }).loadVirtual();
  rmSync(dir, { recursive: true, force: true });
  const problems = [];
  const resolutions = [];
  for (const node of tree.inventory.values()) {
    if (node.extraneous) { continue; }
    for (const edge of node.edgesOut.values()) {
      if (edge.type === "workspace") { continue; }
      resolutions.push([node.location, edge.name, edge.to?.location ?? null]);
      if (edge.invalid || (edge.missing && edge.type !== "optional" && edge.type !== "peerOptional")) {
        problems.push({ at: node.location, name: edge.name, kind: edge.missing ? "missing" : "invalid", peer: edge.peer });
      }
    }
  }
  return { problems, resolutions };
}

// A problem names the install it is in, not the key: a copy of an accepted
// install that npm already installed with a peer missing (legacy-peer-deps)
// has that peer missing wherever it goes.
function problemIdentity (packages, { at, name, kind }) {
  const entry = packages[at] ?? {};
  return `${at === "" ? "(root)" : nameOf(at)}@${entry.version}#${entry.resolved} -> ${name} ${kind}`;
}

// The problems in the repaired lockfile that neither the accepted nor the
// trial lockfile had: the ones the repair made.
async function newArboristProblems ({ accepted, current, terminal, legacyPeers }, repaired) {
  const before = new Set();
  for (const parsed of [accepted, current]) {
    for (const problem of (await arboristView(parsed)).problems) { before.add(problemIdentity(parsed.packages, problem)); }
  }
  const repairedView = await arboristView(repaired);
  return [
    // legacy-peer-deps checks no peers, so npm installs any peer problem.
    ...repairedView.problems.filter((problem) => !before.has(problemIdentity(repaired.packages, problem)) && !(legacyPeers && problem.peer))
      .map((problem) => `npm: ${problem.at || "(root)"} -> ${problem.name} ${problem.kind}`),
    ...needlessCopies({ accepted, current, terminal }, repaired)
  ];
}

// A nested copy npm would not have made: what its parent would resolve to
// without it is already in range. Unless an input has that very copy there,
// the repair added a duplicate - and every one of a name the subset moved is
// a key in the delta that a failing trial can blame. (A settled name's never
// is: it is not in the delta.)
function needlessCopies ({ accepted, current, terminal }, repaired) {
  const packages = repaired.packages;
  const problems = [];
  for (const [key, entry] of Object.entries(packages)) {
    const cut = key.lastIndexOf("/node_modules/");
    if (cut < 0 || entry.link || terminal.includes(nameOf(key))) { continue; }
    if ([accepted, current].some((parsed) => sameSource(parsed.packages[key], entry))) { continue; }
    const parent = key.slice(0, cut);
    const name = nameOf(key);
    const range = packages[parent]?.dependencies?.[name] ?? packages[parent]?.optionalDependencies?.[name];
    if (range === undefined) { continue; }
    const without = { ...packages };
    delete without[key];
    const outer = npmResolve(without, parent, name);
    if (outer !== null && npmRange(packages[outer].version, range)) {
      problems.push(`needless copy: ${key} ${entry.version}, though ${outer} ${packages[outer].version} is in ${range}`);
    }
  }
  return problems;
}

async function arboristSweep (seeds) {
  const failures = new Map();
  let usable = 0;
  let refused = 0;
  for (let seed = 1; seed <= seeds; seed += 1) {
    const scenario = rangedRepairScenario(seed);
    if (scenario === null) { continue; }
    usable += 1;
    const { repaired, error } = runRepair(scenario);
    const problems = error === undefined ? await newArboristProblems(scenario, repaired) : unjustifiedRefusal(scenario, error);
    if (error !== undefined) { refused += 1; }
    for (const problem of problems) {
      const kind = problem.startsWith("needless copy") ? "needless copy" : problem.replace(/node_modules\/\S+|\(root\)|p\d+/g, "_");
      const size = Object.keys(scenario.current.packages).length;
      const known = failures.get(kind);
      if (known === undefined || size < known.size) { failures.set(kind, { seed, size, problem, count: (known?.count ?? 0) + 1 }); }
      else { known.count += 1; }
    }
  }
  return { usable, refused, failures };
}

// Found by the random sweep below against the walk that came before the
// fixpoint repair, each reduced to its smallest shape.
describe("lockfile repair: what the random sweep found", () => {
  const revert = (terminal, accepted, current) => {
    const ledger = newLedger([]);
    for (const name of terminal) { ledger.held_back.push({ name }); }
    return revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
  };

  it("reverts a settled package that moved to another source under the same version", () => {
    // lockDelta compares versions only, so a git commit move never read as a
    // change, and the trial validated against the settled package's other source.
    const root = { name: "fixture", dependencies: { g: "*" } };
    const fromGit = { version: "1.0.0", resolved: "git+ssh://git@github.com/o/g.git#bbb" };
    const accepted = lock({ "": root, "node_modules/g": installed("1.0.0") });
    const current = lock({ "": root, "node_modules/g": fromGit });
    const { reverted, delta } = revert(["g"], accepted, current);
    assert.equal(reverted, true);
    assert.deepEqual(current.packages["node_modules/g"], installed("1.0.0"));
    assert.deepEqual(delta, []);
  });

  for (const section of ["dependencies", "peerDependencies"]) {
    it(`refuses, naming the edge, to delete a settled package the subset's own package needs (${section})`, () => {
      // The trial added t for p 2, and t is settled: the revert deletes it,
      // and nothing the accepted lockfile has can stand in for it.
      const root = { name: "fixture", dependencies: { p: "*" } };
      const accepted = lock({ "": root, "node_modules/p": installed("1.0.0") });
      const current = lock({ "": root, "node_modules/p": installed("2.0.0", { [section]: { t: "^1" } }), "node_modules/t": installed("1.0.0") });
      assert.throws(() => revert(["t"], accepted, current), (error) => error instanceof RepairError && /node_modules\/p -> t/.test(error.message));
    });
  }

  it("does not put back a settled entry that only a package the subset moved used", () => {
    // p7 2 dropped its own copy of p0; p0 is settled, so the revert put that
    // copy back under a p7 that no longer uses it.
    const root = { name: "fixture", dependencies: { p0: "*", p7: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/p0": installed("3.0.0"),
      "node_modules/p7": installed("1.0.0", { dependencies: { p0: "^1" } }),
      "node_modules/p7/node_modules/p0": installed("1.0.0")
    });
    const current = lock({ "": root, "node_modules/p0": installed("3.0.0"), "node_modules/p7": installed("2.0.0") });
    const { delta } = revert(["p0"], accepted, current);
    assert.equal(Object.hasOwn(current.packages, "node_modules/p7/node_modules/p0"), false);
    assert.deepEqual(delta, [entry("p7", "1.0.0", "2.0.0")]);
  });

  it("takes the omissions both flag sets agree on when the exact flags would skip an entry somewhere the old ones did not", () => {
    // After x goes back to 1, s is a production dependency again and q is
    // its required peer. The trial left q devOptional; exact is peer. Each
    // skips q where the other does not, so the old rule kept devOptional,
    // and --omit=dev --omit=optional skipped a production dependency.
    const root = { name: "fixture", dependencies: { x: "*" }, devDependencies: { s: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0", { dependencies: { s: "^1" } }),
      "node_modules/s": installed("1.0.0", { peerDependencies: { q: "^1" } }),
      "node_modules/q": installed("1.0.0", { peer: true })
    });
    const current = lock({
      "": root,
      "node_modules/x": installed("2.0.0", { optionalDependencies: { q: "^1" } }),
      "node_modules/s": installed("1.0.0", { dev: true, peerDependencies: { q: "^1" } }),
      "node_modules/q": installed("1.0.0", { devOptional: true })
    });
    revert(["x"], accepted, current);
    const flags = ["dev", "optional", "devOptional", "peer"].filter((flag) => current.packages["node_modules/q"][flag]);
    assert.deepEqual(flags, []);
  });
});

describe("lockfile repair: what the random sweep found after the fixpoint", () => {
  const revert = (terminal, accepted, current) => {
    const ledger = newLedger([]);
    for (const name of terminal) { ledger.held_back.push({ name }); }
    return revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
  };

  it("prunes what is nested under a pruned entry, even a copy the accepted lockfile has at that key", () => {
    // p2 3 was only x 2's; it goes, and the c nested under it - identical to
    // the accepted lockfile's c under p2 2 - was left under a p2 not there.
    const root = { name: "fixture", dependencies: { x: "*", p6: "*", c: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0"),
      "node_modules/p6": installed("1.0.0", { dependencies: { p2: "^2" } }),
      "node_modules/p2": installed("2.0.0", { dependencies: { c: "^1" } }),
      "node_modules/p2/node_modules/c": installed("1.0.0"),
      "node_modules/c": installed("2.0.0")
    });
    const current = lock({
      "": root,
      "node_modules/x": installed("2.0.0", { dependencies: { p2: "^3" } }),
      "node_modules/p6": installed("2.0.0"),
      "node_modules/p2": installed("3.0.0", { dependencies: { c: "^1" } }),
      "node_modules/p2/node_modules/c": installed("1.0.0"),
      "node_modules/c": installed("2.0.0")
    });
    const { pruned } = revert(["x"], accepted, current);
    assert.deepEqual(pruned, ["node_modules/p2", "node_modules/p2/node_modules/c"]);
    assert.equal(Object.hasOwn(current.packages, "node_modules/p2/node_modules/c"), false);
  });

  it("puts back a copy the prune removed before the restore reached its user again", () => {
    // Nothing reached k until m came back for x 1, so the prune took k's own
    // d 2, and k - kept as accepted - fell through to the subset's d 1.
    const root = { name: "fixture", dependencies: { x: "*", d: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/x": installed("1.0.0", { dependencies: { m: "^1" } }),
      "node_modules/m": installed("1.0.0", { dependencies: { k: "^1" } }),
      "node_modules/k": installed("1.0.0", { dependencies: { d: "^2" } }),
      "node_modules/d": installed("2.0.0")
    });
    const current = lock({
      "": root,
      "node_modules/x": installed("2.0.0", { dependencies: { y: "^1" } }),
      "node_modules/y": installed("1.0.0", { dependencies: { k: "^1" } }),
      "node_modules/k": installed("1.0.0", { dependencies: { d: "^2" } }),
      "node_modules/d": installed("1.0.0"),
      "node_modules/k/node_modules/d": installed("2.0.0")
    });
    revert(["x"], accepted, current);
    assert.deepEqual(missingDependencies(current), []);
    assert.equal(current.packages["node_modules/k/node_modules/d"].version, "2.0.0");
    assert.equal(current.packages["node_modules/d"].version, "1.0.0");
  });

  it("nests only the entry, not its subtree, when the copy would go under a copy of itself", () => {
    // b 2 needs the a it is nested in. The subset's a 2 now sits beside it and
    // shadows that; nesting a 1 with its whole subtree under b repeats the
    // cycle a level down every pass. a 1 alone resolves its b and c upward.
    const root = { name: "fixture", dependencies: { a: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/a": installed("1.0.0", { dependencies: { b: ">=2", c: "^1" } }),
      "node_modules/a/node_modules/b": installed("2.0.0", { dependencies: { a: "^1" } }),
      "node_modules/a/node_modules/c": installed("1.0.0", { dependencies: { a: "^2" } }),
      "node_modules/a/node_modules/c/node_modules/a": installed("2.0.0")
    });
    const current = lock({
      "": root,
      "node_modules/a": installed("1.0.0", { dependencies: { b: ">=2", c: "^1" } }),
      "node_modules/a/node_modules/b": installed("3.0.0"),
      "node_modules/a/node_modules/c": installed("1.0.0", { dependencies: { a: "^2" } }),
      "node_modules/a/node_modules/a": installed("2.0.0")
    });
    const { restored } = revert(["b"], accepted, current);
    assert.deepEqual(missingDependencies(current), []);
    assert.deepEqual(restored, ["node_modules/a/node_modules/b/node_modules/a"]);
    assert.equal(current.packages[resolveIn(current.packages, "node_modules/a/node_modules/b", "a")].version, "1.0.0");
  });

  it("does not refuse over an edge the trial's own lockfile left unresolved too (legacy-peer-deps, file:..)", () => {
    // npm already installs these without; the revert of x has nothing to do
    // with them, and refusing would hold every trial in such a repo.
    const root = { name: "fixture", dependencies: { x: "*", plug: "*" }, devDependencies: { lib: "file:.." } };
    const shared = {
      "node_modules/plug": installed("1.0.0", { peerDependencies: { react: "^18" } }),
      "node_modules/lib": { resolved: "..", link: true },
      "..": { name: "lib", version: "1.0.0", dependencies: { foo: "^1" } }
    };
    const accepted = lock({ "": root, ...shared, "node_modules/x": installed("1.0.0") });
    const current = lock({ "": root, ...shared, "node_modules/x": installed("2.0.0") });
    const { reverted, delta } = revert(["x"], accepted, current);
    assert.equal(reverted, true);
    assert.deepEqual(delta, []);
  });

  it("does not refuse over a peer the accepted lockfile left unresolved itself, when the trial made it a dependency", () => {
    // legacy-peer-deps: x 1's react peer was never installed. x 2 depends on
    // react outright, so the trial resolved it; reverting both puts back the
    // accepted graph, gap and all, which npm already installs.
    const root = { name: "fixture", dependencies: { x: "*" } };
    const accepted = lock({ "": root, "node_modules/x": installed("1.0.0", { peerDependencies: { react: "^18" } }) });
    const current = lock({
      "": root,
      "node_modules/x": installed("2.0.0", { dependencies: { react: "^18" } }),
      "node_modules/react": installed("18.0.0")
    });
    const { reverted, delta } = revert(["x", "react"], accepted, current);
    assert.equal(reverted, true);
    assert.deepEqual(delta, []);
    assert.equal(current.packages["node_modules/x"].version, "1.0.0");
    assert.equal(Object.hasOwn(current.packages, "node_modules/react"), false);
  });

  it("settles on a cycle between versions instead of nesting it ever deeper (seed 4493)", () => {
    const scenario = randomRepairScenario(4493);
    const { repaired, result, error } = runRepair(scenario);
    assert.equal(error, undefined, error?.message);
    assert.deepEqual(repairViolations(scenario, repaired, result), []);
  });
});

describe("lockfile repair, over many random graphs", () => {
  it("lays out random graphs the way it means to: every edge resolves, and most draws are usable", () => {
    let usable = 0;
    for (let seed = 1; seed <= 200; seed += 1) {
      const scenario = randomRepairScenario(seed);
      if (scenario === null) { continue; }
      usable += 1;
      for (const parsed of [scenario.accepted, scenario.current]) {
        const problems = repairViolations({ ...scenario, terminal: [], trialRoot: [] }, parsed, { delta: [] }).filter((problem) => /^missing/.test(problem));
        assert.deepEqual(problems, [], `seed ${seed}`);
      }
    }
    assert.ok(usable >= 100, `only ${usable} of 200 draws were usable (${JSON.stringify(stats)})`);
  });

  it("repairs every reverted lockfile soundly", (t) => {
    const started = Date.now();
    const { usable, refused, failures } = sweepRepair(500);
    const report = [...failures.entries()].map(([kind, f]) => `${kind}: ${f.count}x, smallest seed ${f.seed} (${f.size} keys): ${f.problem}`).join("\n");
    assert.equal(report, "", `${failures.size} kinds of violation over ${usable} usable scenarios:\n${report}`);
    // Refusing is the honest answer for some draws, but not the usual one.
    // These pins are all exact, so a package the subset moved that needs a
    // settled one at its new version has nothing accepted in range: npm ci
    // would refuse that lockfile as out of sync, so it is held instead.
    assert.ok(refused < usable / 4, `refused ${refused} of ${usable}`);
    // Reported, and bounded only loosely: a busy runner must not fail it, but a
    // repair that stops converging still does.
    const elapsed = Date.now() - started;
    t.diagnostic(`took ${elapsed} ms`);
    assert.ok(elapsed < 15000, `took ${elapsed} ms`);
  });
});

describe("satisfies, against npm's own semver", () => {
  // A small range grammar: partial and x versions, every operator, carets
  // and tildes on 0.x, prereleases, hyphens, AND, OR and stray whitespace.
  function randomRange (random) {
    const part = () => pick(random, ["0", "1", "2", "3", "10", "x", "*"]);
    const version = () => {
      const depth = pick(random, [1, 2, 3, 3, 3]);
      const parts = [pick(random, ["0", "1", "2", "3"]), part(), part()].slice(0, depth);
      const pre = depth === 3 && !parts.some((p) => /[x*]/.test(p)) && random() < 0.2 ? `-${pick(random, ["beta", "0", "rc.1", "alpha.2"])}` : "";
      return `${pick(random, ["", "", "", "v", "="])}${parts.join(".")}${pre}`;
    };
    const comparator = () => `${pick(random, ["", "^", "~", "~>", ">", ">=", "<", "<=", "=", "", "^", "~"])}${random() < 0.1 ? " " : ""}${version()}`;
    const set = () => (random() < 0.15 ? `${version()} - ${version()}` : Array.from({ length: pick(random, [1, 1, 2]) }, comparator).join(" "));
    return Array.from({ length: pick(random, [1, 1, 1, 2]) }, set).join(random() < 0.5 ? " || " : "||");
  }
  const randomVersion = (random) => `${pick(random, ["0", "1", "2", "3", "10"])}.${pick(random, ["0", "1", "2", "3"])}.${pick(random, ["0", "1", "2", "3"])}${random() < 0.25 ? `-${pick(random, ["beta", "0", "1", "rc.1", "alpha.2", "beta.10"])}` : ""}`;

  it("agrees with npm's semver on random versions and ranges", needsNpm, () => {
    assert.equal(npmInternals.unavailable, undefined);
    const random = lcg(7);
    const mismatches = [];
    for (let i = 0; i < 5000; i++) {
      const range = randomRange(random);
      if (npmInternals.semver.validRange(range) === null) { continue; }
      for (let j = 0; j < 3; j++) {
        const version = randomVersion(random);
        const ours = satisfies(version, range);
        if (ours !== npmRange(version, range)) { mismatches.push(`${version} in ${JSON.stringify(range)}: ours ${ours}, npm ${npmRange(version, range)}`); }
      }
    }
    assert.deepEqual(mismatches.slice(0, 10), []);
  });

  it("agrees with npm's semver on the cases that trip matchers up", needsNpm, () => {
    assert.equal(npmInternals.unavailable, undefined);
    const ranges = ["^0.0.3", "^0.2.3", "^0.x", "^0.0", "^0", "~1", "~1.2", "~0.2.3", "1.x || >=2.5.0", "1.2.3 - 2.3.4", "1.2 - 2", "* - 2", "v1.2.3", "=1.2.3",
      ">= 1.2.3 < 2", "^1.2.3-beta.1", "~1.2.3-rc.1", "<1.x", "<=1.2", ">1", ">1.2", "*", "", "x", "1.2.x", "  ^1.0.0  ", ">=1.0.0-0", "<2.0.0-0"];
    const versions = ["0.0.3", "0.0.4", "0.2.3", "0.2.9", "0.3.0", "1.0.0", "1.2.3", "1.2.3-beta.2", "1.2.4-beta.1", "1.3.0", "2.0.0", "2.0.0-0", "2.3.4", "2.5.0", "1.0.0-rc.1"];
    const mismatches = [];
    for (const range of ranges) {
      for (const version of versions) {
        if (satisfies(version, range) !== npmRange(version, range)) { mismatches.push(`${version} in ${JSON.stringify(range)}: ours ${satisfies(version, range)}`); }
      }
    }
    assert.deepEqual(mismatches, []);
  });

  it("does not guess at a spec that is not a semver range", () => {
    for (const spec of ["latest", "next", "github:o/r", "o/r", "git+ssh://git@github.com/o/r.git#v1", "file:../lib", "link:../lib", "https://r/x.tgz", "workspace:*", "1.2.3.4", "^x.y"]) {
      assert.equal(satisfies("1.0.0", spec), null, spec);
    }
    assert.equal(satisfies("1.4.0", "npm:@s/x@^1.2.0"), true);
    assert.equal(satisfies("not-a-version", "^1.0.0"), null);
  });
});

// Found by the Arborist sweep below against the exact-version repair, each
// reduced by hand to its smallest shape.
describe("lockfile repair: what npm's Arborist found", () => {
  const revert = (terminal, accepted, current) => {
    const ledger = newLedger([]);
    for (const name of terminal) { ledger.held_back.push({ name }); }
    return revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
  };

  it("gives a package the subset moved the accepted copy of a settled package it needs, when the one put back is out of its range (seed 123)", () => {
    // a 2 needs c ^2. Settling c puts c 1 back at the top, where a 2 would
    // resolve it; the accepted lockfile's c 2 (under b) goes under a too.
    const root = { name: "fixture", dependencies: { a: "*", b: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/a": installed("1.0.0", { dependencies: { c: "^1.0.0" } }),
      "node_modules/b": installed("1.0.0", { dependencies: { c: "^2.0.0" } }),
      "node_modules/c": installed("1.0.0"),
      "node_modules/b/node_modules/c": installed("2.0.0")
    });
    const current = lock({
      "": root,
      "node_modules/a": installed("2.0.0", { dependencies: { c: "^2.0.0" } }),
      "node_modules/b": installed("1.0.0", { dependencies: { c: "^2.0.0" } }),
      "node_modules/c": installed("2.0.0")
    });
    revert(["c"], accepted, current);
    assert.equal(current.packages[resolveIn(current.packages, "node_modules/a", "c")].version, "2.0.0");
    assert.equal(current.packages[resolveIn(current.packages, "node_modules/b", "c")].version, "2.0.0");
    // Every c left is an accepted install; the c 1 only a 1 used is gone.
    assert.deepEqual(Object.keys(current.packages).filter((key) => key.endsWith("node_modules/c")).map((key) => current.packages[key].version), ["2.0.0", "2.0.0"]);
  });

  it("holds when nothing accepted is in range for what a package the subset moved needs", () => {
    const root = { name: "fixture", dependencies: { a: "*" } };
    const accepted = lock({ "": root, "node_modules/a": installed("1.0.0", { dependencies: { c: "^1.0.0" } }), "node_modules/c": installed("1.0.0") });
    const current = lock({ "": root, "node_modules/a": installed("2.0.0", { dependencies: { c: "^2.0.0" } }), "node_modules/c": installed("2.0.0") });
    assert.throws(() => revert(["c"], accepted, current), (error) => error instanceof RepairError && error.edges.includes("node_modules/a -> c"));
  });

  it("holds a reverted package whose required peer the subset moved out of its range (risk 4)", () => {
    // plugin 1 wants eslint ^1; the subset brought eslint 2. Validating it
    // anyway blames eslint for plugin's incompatibility.
    const root = { name: "fixture", dependencies: { plugin: "*", eslint: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/plugin": installed("1.0.0", { peerDependencies: { eslint: "^1.0.0" } }),
      "node_modules/eslint": installed("1.0.0", { peer: true })
    });
    const current = lock({
      "": root,
      "node_modules/plugin": installed("2.0.0", { peerDependencies: { eslint: "^2.0.0" } }),
      "node_modules/eslint": installed("2.0.0", { peer: true })
    });
    assert.throws(() => revert(["plugin"], accepted, current), (error) => error instanceof RepairError && error.edges.includes("node_modules/plugin -> eslint"));
  });

  it("lets a reverted package use what the subset moved within its range, instead of nesting the old copy (risk 3)", () => {
    const root = { name: "fixture", dependencies: { x: "*", debug: "*" } };
    const accepted = lock({ "": root, "node_modules/x": installed("1.0.0", { dependencies: { debug: "^4.0.0" } }), "node_modules/debug": installed("4.0.0") });
    const current = lock({ "": root, "node_modules/x": installed("2.0.0", { dependencies: { debug: "^4.0.0" } }), "node_modules/debug": installed("4.1.0") });
    const { delta } = revert(["x"], accepted, current);
    assert.equal(Object.hasOwn(current.packages, "node_modules/x/node_modules/debug"), false);
    assert.deepEqual(delta.map((entry) => `${entry.path} ${entry.from}->${entry.to}`), ["node_modules/debug 4.0.0->4.1.0"]);
  });

  it("takes back out a settled package's old copy the revert nested under a package the subset moved that no longer wants it (seed 246)", () => {
    // p0 1 needed p4 2, nested under it. The subset's p0 2 wants ^1 and uses
    // the p4 1.1.0 at the top; putting p4 2 back under it shadows that.
    const root = { name: "fixture", dependencies: { p0: "*", p4: "*" } };
    const accepted = lock({
      "": root,
      "node_modules/p0": installed("1.0.0", { dependencies: { p4: "2.0.0" } }),
      "node_modules/p0/node_modules/p4": installed("2.0.0"),
      "node_modules/p4": installed("1.1.0")
    });
    const current = lock({ "": root, "node_modules/p0": installed("2.0.0", { dependencies: { p4: "^1.0.0" } }), "node_modules/p4": installed("1.1.0") });
    const { delta } = revert(["p4"], accepted, current);
    assert.equal(Object.hasOwn(current.packages, "node_modules/p0/node_modules/p4"), false);
    assert.deepEqual(delta.map((entry) => entry.path), ["node_modules/p0"]);
  });

  it("settles on the accepted install where an override put it outside the declared range (replay: lighthouse and @sentry/node)", () => {
    // An override resolved y 10 for x's ^11. Putting x 1 back has to put back
    // that same y, out of range or not, and stop there: it is what npm
    // installed, and asking for one in range would never settle.
    const root = { name: "fixture", dependencies: { x: "*" } };
    const accepted = lock({ "": root, "node_modules/x": installed("1.0.0", { dependencies: { y: "^11.0.0" } }), "node_modules/y": installed("10.0.0") });
    const current = lock({ "": root, "node_modules/x": installed("2.0.0") });
    const { delta } = revert(["x"], accepted, current);
    assert.deepEqual(current.packages, accepted.packages);
    assert.deepEqual(delta, []);
  });

  it("keeps what the accepted lockfile resolved for an edge an override put out of range, when the subset left the package alone (replay: webdriver and undici)", () => {
    const root = { name: "fixture", dependencies: { w: "*", u: "*" } };
    const accepted = lock({ "": root, "node_modules/w": installed("1.0.0", { dependencies: { u: "^7.16.0" } }), "node_modules/u": installed("7.15.0") });
    const current = lock({ "": root, "node_modules/w": installed("1.0.0", { dependencies: { u: "^7.16.0" } }), "node_modules/u": installed("7.16.0") });
    const { delta } = revert(["u"], accepted, current);
    assert.deepEqual(current.packages, accepted.packages);
    assert.deepEqual(delta, []);
  });

  it("holds a settled package the root's own range, raised by the update, no longer allows going back", () => {
    // npm update raised the root's range to ^10.0.1; npm ci checks the root
    // against package.json, so 10.0.0 cannot come back.
    const accepted = lock({ "": { name: "fixture", devDependencies: { e: "^10.0.0" } }, "node_modules/e": installed("10.0.0", { dev: true }) });
    const current = lock({ "": { name: "fixture", devDependencies: { e: "^10.0.1" } }, "node_modules/e": installed("10.0.1", { dev: true }) });
    assert.throws(() => revert(["e"], accepted, current), (error) => error instanceof RepairError && error.edges.includes("(root) -> e"));
  });

  it("resolves a workspace's dependencies where npm does: a plain directory above it is not looked in, an enclosing workspace is", needsNpm, async () => {
    assert.equal(npmInternals.unavailable, undefined);
    const parsed = lock({
      "": { name: "fixture", workspaces: ["packages/a", "packages/a/app", "tools/b/web"] },
      "node_modules/a": { resolved: "packages/a", link: true },
      "node_modules/app": { resolved: "packages/a/app", link: true },
      "node_modules/web": { resolved: "tools/b/web", link: true },
      "packages/a": { name: "a", version: "1.0.0" },
      "packages/a/app": { name: "app", version: "1.0.0", dependencies: { z: "*" } },
      "packages/a/node_modules/z": installed("2.0.0"),
      "tools/b/web": { name: "web", version: "1.0.0", dependencies: { z: "*" } },
      "tools/b/node_modules/z": installed("3.0.0"),
      "node_modules/z": installed("1.0.0")
    });
    const { resolutions } = await arboristView(parsed);
    const npmSays = Object.fromEntries(resolutions.filter(([, name]) => name === "z").map(([at, , to]) => [at, to]));
    assert.deepEqual(npmSays, { "packages/a/app": "packages/a/node_modules/z", "tools/b/web": "node_modules/z" });
    for (const [at, to] of Object.entries(npmSays)) { assert.equal(resolveIn(parsed.packages, at, "z"), to, at); }
  });
});

// PERF-5018: active-monitoring-wdiohelper#109's bisect reverted
// @puppeteer/browsers to 3.2.7 under a puppeteer-core 25.19.0 that pins it at
// exactly 3.3.0, npm ci refused the lockfile, and the run aborted with no
// report. The bisect that ran there predated the repair (PERF-4829); these pin
// the exact-version shapes so it cannot come back. PERF-4830: vitest and
// @vitest/coverage-v8 pin each other as exact peers, so neither can be
// reverted while the other stays moved.
describe("lockfile repair: exact pins (PERF-5018, PERF-4830)", () => {
  const revert = (terminal, accepted, current) => {
    const ledger = newLedger([]);
    for (const name of terminal) { ledger.held_back.push({ name }); }
    return revertTerminalEntries(ledger, current, accepted, lockDelta(accepted, current));
  };
  const puppeteer = (core, browsers, extra = {}) => lock({
    "": { name: "fixture", devDependencies: { "puppeteer-core": "^25.17.0", eslint: "^10.0.0" } },
    "node_modules/puppeteer-core": installed(core, { dev: true, dependencies: { "@puppeteer/browsers": browsers } }),
    "node_modules/@puppeteer/browsers": installed(browsers, { dev: true }),
    "node_modules/eslint": installed("10.15.0", { dev: true, dependencies: { "brace-expansion": "^5.0.0" } }),
    ...extra
  });

  it("holds a package the subset moved that pins a settled one exactly at a version the accepted lockfile never had (active-monitoring-wdiohelper#109)", () => {
    const accepted = puppeteer("25.17.0", "3.2.7", { "node_modules/eslint/node_modules/brace-expansion": installed("5.0.13", { dev: true }) });
    const current = puppeteer("25.19.0", "3.3.0", { "node_modules/eslint/node_modules/brace-expansion": installed("5.1.2", { dev: true }) });
    assert.throws(() => revert(["@puppeteer/browsers", "brace-expansion"], accepted, current),
      (error) => error instanceof RepairError && error.edges.includes("node_modules/puppeteer-core -> @puppeteer/browsers"));
  });

  it("gives a package the subset moved the accepted copy at the exact version it pins, where the accepted lockfile has one, and npm accepts the result", needsNpm, async () => {
    // Another package already had @puppeteer/browsers 3.3.0 nested under it,
    // so the pin can be met from the accepted lockfile. The 3.2.7 only
    // puppeteer-core 25.17.0 used goes, as npm would drop it.
    const root = { name: "fixture", devDependencies: { "puppeteer-core": "^25.17.0", launcher: "^1.0.0" } };
    const accepted = lock({
      "": root,
      "node_modules/puppeteer-core": installed("25.17.0", { dev: true, dependencies: { "@puppeteer/browsers": "3.2.7" } }),
      "node_modules/@puppeteer/browsers": installed("3.2.7", { dev: true }),
      "node_modules/launcher": installed("1.0.0", { dev: true, dependencies: { "@puppeteer/browsers": "3.3.0" } }),
      "node_modules/launcher/node_modules/@puppeteer/browsers": installed("3.3.0", { dev: true })
    });
    const current = lock({
      "": root,
      "node_modules/puppeteer-core": installed("25.19.0", { dev: true, dependencies: { "@puppeteer/browsers": "3.3.0" } }),
      "node_modules/@puppeteer/browsers": installed("3.3.0", { dev: true }),
      "node_modules/launcher": installed("1.0.0", { dev: true, dependencies: { "@puppeteer/browsers": "3.3.0" } })
    });
    const repaired = structuredClone(current);
    const { delta } = revert(["@puppeteer/browsers"], structuredClone(accepted), repaired);
    for (const at of ["node_modules/puppeteer-core", "node_modules/launcher"]) {
      assert.equal(repaired.packages[resolveIn(repaired.packages, at, "@puppeteer/browsers")].version, "3.3.0", at);
    }
    assert.equal(Object.hasOwn(repaired.packages, "node_modules/@puppeteer/browsers"), false);
    assert.deepEqual(delta.map((entry) => `${entry.path} ${entry.from}->${entry.to}`), ["node_modules/puppeteer-core 25.17.0->25.19.0"]);
    assert.deepEqual(await newArboristProblems({ accepted, current, terminal: ["@puppeteer/browsers"], legacyPeers: false }, repaired), []);
  });

  // vitest 5.0.3 declares peer @vitest/coverage-v8 "5.0.3" (optional), and
  // @vitest/coverage-v8 5.0.3 declares peer vitest "5.0.3", as published.
  const vitest = (version) => lock({
    "": { name: "fixture", devDependencies: { vitest: "^5.0.3", "@vitest/coverage-v8": "^5.0.3" } },
    "node_modules/vitest": installed(version, {
      dev: true, peerDependencies: { "@vitest/coverage-v8": version }, peerDependenciesMeta: { "@vitest/coverage-v8": { optional: true } }
    }),
    "node_modules/@vitest/coverage-v8": installed(version, { dev: true, peerDependencies: { vitest: version } })
  });

  it("never reverts one of a pair of exact peers while keeping the other moved, whichever one is settled", async () => {
    for (const settled of ["vitest", "@vitest/coverage-v8"]) {
      assert.throws(() => revert([settled], vitest("5.0.3"), vitest("5.0.5")), (error) => error instanceof RepairError
        && error.edges.includes("node_modules/vitest -> @vitest/coverage-v8")
        && error.edges.includes("node_modules/@vitest/coverage-v8 -> vitest"), settled);
    }
    if (npmInternals.unavailable !== undefined) { return; }
    // Why it holds: the split is a lockfile npm ci refuses on both edges.
    const split = vitest("5.0.5");
    split.packages["node_modules/@vitest/coverage-v8"] = vitest("5.0.3").packages["node_modules/@vitest/coverage-v8"];
    const { problems } = await arboristView(split);
    assert.deepEqual(problems.map(({ at, name, kind }) => `${at} -> ${name} ${kind}`).sort(),
      ["node_modules/@vitest/coverage-v8 -> vitest invalid", "node_modules/vitest -> @vitest/coverage-v8 invalid"]);
  });

  it("leaves a pair of exact peers alone when neither is settled, and reverts both when both are", () => {
    const untouched = vitest("5.0.5");
    assert.deepEqual(revert(["left-pad"], vitest("5.0.3"), untouched).reverted, false);
    assert.deepEqual(untouched.packages, vitest("5.0.5").packages);
    const both = vitest("5.0.5");
    const { delta } = revert(["vitest", "@vitest/coverage-v8"], vitest("5.0.3"), both);
    assert.deepEqual(both.packages, vitest("5.0.3").packages);
    assert.deepEqual(delta, []);
  });
});

// Seeds the long runs (20,000 exact-pin draws, 5,000 ranged) found that the
// CI-sized sweeps do not reach, each a shape the repair got wrong once: a
// prune and a restore undoing each other, a take-out and a write in one pass,
// an optional peer left out of range, an orphan the subset made, a copy a
// wider range already served.
describe("lockfile repair: what the long sweeps found", () => {
  it("repairs the exact-pin seeds soundly", () => {
    for (const seed of [5320, 6525, 10450, 17653]) {
      const scenario = randomRepairScenario(seed);
      const { repaired, result, error } = runRepair(scenario);
      const problems = error === undefined ? repairViolations(scenario, repaired, result) : unjustifiedRefusal(scenario, error);
      assert.deepEqual(problems, [], `seed ${seed}`);
    }
  });

  it("repairs the ranged seeds to a lockfile npm accepts", needsNpm, async () => {
    assert.equal(npmInternals.unavailable, undefined);
    for (const seed of [536, 1709, 2428, 3759, 4049]) {
      const scenario = rangedRepairScenario(seed);
      const { repaired, error } = runRepair(scenario);
      const problems = error === undefined ? await newArboristProblems(scenario, repaired) : unjustifiedRefusal(scenario, error);
      assert.deepEqual(problems, [], `seed ${seed}`);
    }
  });
});

describe("lockfile repair, checked by npm's own Arborist", () => {
  it("lays out ranged graphs npm itself accepts, and resolves every edge where npm does", needsNpm, async () => {
    assert.equal(npmInternals.unavailable, undefined);
    let usable = 0;
    const disagreements = [];
    for (let seed = 1; seed <= 300; seed += 1) {
      const scenario = rangedRepairScenario(seed);
      if (scenario === null) { continue; }
      usable += 1;
      for (const parsed of [scenario.accepted, scenario.current]) {
        const { problems, resolutions } = await arboristView(parsed);
        // legacy-peer-deps installs no peers and checks none, and npm installs
        // it that way.
        assert.deepEqual(problems.filter((problem) => !(scenario.legacyPeers && problem.peer)), [], `seed ${seed}`);
        for (const [at, name, to] of resolutions) {
          if (resolveIn(parsed.packages, at, name) !== to) { disagreements.push(`seed ${seed}: ${at || "(root)"} -> ${name}: npm ${to}, resolveIn ${resolveIn(parsed.packages, at, name)}`); }
        }
      }
    }
    assert.deepEqual(disagreements.slice(0, 5), []);
    assert.ok(usable >= 90, `only ${usable} of 300 draws were usable (${JSON.stringify(rangedStats)})`);
  });

  it("leaves nothing npm would find missing or out of range that neither input had, and no copy npm would not make", needsNpm, async (t) => {
    assert.equal(npmInternals.unavailable, undefined);
    const started = Date.now();
    const { usable, refused, failures } = await arboristSweep(300);
    const report = [...failures.entries()].map(([kind, f]) => `${kind}: ${f.count}x, smallest seed ${f.seed} (${f.size} keys): ${f.problem}`).join("\n");
    assert.equal(report, "", `${failures.size} kinds of violation over ${usable} usable scenarios (${refused} refused):\n${report}`);
    assert.ok(refused < usable / 3, `refused ${refused} of ${usable}`);
    const elapsed = Date.now() - started;
    t.diagnostic(`took ${elapsed} ms`);
    assert.ok(elapsed < 15000, `took ${elapsed} ms`);
  });
});



