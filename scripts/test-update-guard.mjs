/**
 * Regression test for the update guard (v0.4.2, extended in v0.4.9).
 *
 * Bug 1 (v0.4.2): electron-updater leaves `pending\update-info.json` behind after
 * a SUCCESSFUL install, so a bare marker made the plugin answer 409 forever and
 * permanently disabled the restart button. The Host guard must compare the
 * marker's version against the running build and block only a strictly newer one.
 *
 * Bug 2 (v0.4.9): only the Host half got the version-aware check. The detached
 * helper still aborted on `fs.existsSync(marker)`, so every restart the Host
 * approved died in the helper ~380 ms later with
 * `aborting: pending update marker appeared`. Both halves now share
 * lib/app-version.cjs, and the source-level checks below keep them from drifting
 * apart again.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { compareVersion, pendingUpdate, readAppVersion } from "../lib/index.js";
import shared from "../lib/app-version.cjs";

const PLUGIN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const HELPER_SOURCE = readFileSync(join(PLUGIN_DIR, "lib", "restart-helper.cjs"), "utf8");
const EXE = "D:\\APP\\DeepseekH\\DeepSeek Harness.exe";
const LIVE_MARKER = join(
	process.env.LOCALAPPDATA ?? "",
	"@deepseek-aidsh-desktop-updater",
	"pending",
	"update-info.json"
);

let failures = 0;
const check = (label, fn) => {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (error) {
		failures += 1;
		console.log(`FAIL ${label}: ${error.message}`);
	}
};

check("compareVersion equal builds", () => assert.equal(compareVersion("0.2.1-rc.3", "0.2.1-rc.3"), 0));
check("compareVersion older prerelease", () => assert.ok(compareVersion("0.2.1-rc.2", "0.2.1-rc.3") < 0));
check("compareVersion newer prerelease", () => assert.ok(compareVersion("0.2.1-rc.4", "0.2.1-rc.3") > 0));
check("compareVersion minor bump", () => assert.ok(compareVersion("0.2.2", "0.2.1-rc.3") > 0));
check("compareVersion stable beats prerelease", () => assert.ok(compareVersion("0.2.1", "0.2.1-rc.3") > 0));

check("lib/index.js re-exports the one shared guard module", () => {
	assert.equal(compareVersion, shared.compareVersion);
	assert.equal(readAppVersion, shared.readAppVersion);
	assert.equal(pendingUpdate, shared.pendingUpdate);
});

check("shouldAbortForPendingUpdate blocks none of the non-newer states", () => {
	assert.equal(shared.shouldAbortForPendingUpdate(null), false, "no marker must never block");
	assert.equal(shared.shouldAbortForPendingUpdate({ stale: true }), false, "leftover marker must not block");
	assert.equal(shared.shouldAbortForPendingUpdate({ stale: null }), false, "unreadable version must not block");
	assert.equal(shared.shouldAbortForPendingUpdate({ stale: false }), true, "a real newer update must block");
});

check("helper uses the shared, version-aware guard", () => {
	assert.match(HELPER_SOURCE, /require\("\.\/app-version\.cjs"\)/u);
	assert.match(HELPER_SOURCE, /shouldAbortForPendingUpdate\(pending\)/u);
	assert.doesNotMatch(HELPER_SOURCE, /existsSync\(PENDING_MARKER\)/u, "old existence-only guard is back");
	assert.doesNotMatch(HELPER_SOURCE, /aborting: pending update marker appeared/u, "old unconditional abort is back");
});

check("helper checks the guard before the dry-run return", () => {
	const guard = HELPER_SOURCE.indexOf("shouldAbortForPendingUpdate(pending)");
	const dryRun = HELPER_SOURCE.indexOf("dry run: no action taken");
	assert.ok(guard >= 0 && dryRun >= 0 && guard < dryRun, `guard@${guard} dryRun@${dryRun}`);
});

const bumpPatch = (version) => {
	const parts = /^(\d+)\.(\d+)\.(\d+)/u.exec(String(version));
	return parts === null ? null : `${parts[1]}.${parts[2]}.${Number(parts[3]) + 1}`;
};

if (existsSync(EXE)) {
	const installed = readAppVersion(EXE);
	check(`readAppVersion returns a version (${installed})`, () => {
		assert.match(String(installed), /^\d+\.\d+\.\d+/u);
	});

	if (installed !== null) {
		const dir = mkdtempSync(join(tmpdir(), "dsh-update-guard-"));
		const marker = join(dir, "update-info.json");
		const writeMarker = (fileName) => writeFileSync(marker, JSON.stringify({ fileName }), "utf8");
		try {
			writeMarker(`deepseek-harness-${installed}-win-x64.exe`);
			const leftover = pendingUpdate(marker, EXE);
			console.log(`     leftover marker: v${leftover?.version} vs installed v${leftover?.currentVersion} -> stale=${leftover?.stale}`);
			check("marker for the installed build is stale and allowed", () => {
				assert.equal(leftover?.stale, true);
				assert.equal(shared.shouldAbortForPendingUpdate(leftover), false);
			});

			const newer = bumpPatch(installed);
			writeMarker(`deepseek-harness-${newer}-win-x64.exe`);
			const real = pendingUpdate(marker, EXE);
			console.log(`     newer marker:    v${real?.version} vs installed v${real?.currentVersion} -> stale=${real?.stale}`);
			check("marker for a newer build blocks the restart", () => {
				assert.equal(real?.stale, false);
				assert.equal(shared.shouldAbortForPendingUpdate(real), true);
			});

			writeFileSync(marker, "{ this is not json", "utf8");
			check("unreadable marker fails OPEN (restart still allowed)", () => {
				assert.equal(pendingUpdate(marker, EXE), null);
				assert.equal(shared.shouldAbortForPendingUpdate(pendingUpdate(marker, EXE)), false);
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	if (existsSync(LIVE_MARKER)) {
		const pending = pendingUpdate(LIVE_MARKER, EXE);
		console.log(
			`     live marker: pending v${pending?.version} vs installed v${pending?.currentVersion} -> stale=${pending?.stale}`
		);
		check("live leftover marker is classified stale (restart allowed)", () => {
			assert.equal(pending?.stale, true);
			assert.equal(shared.shouldAbortForPendingUpdate(pending), false);
		});
	} else {
		console.log("     no live pending marker present (nothing to classify)");
	}
} else {
	console.log("SKIP live checks: exe not found at " + EXE);
}

if (failures > 0) {
	console.log(`\n${failures} check(s) FAILED`);
	process.exit(1);
}
console.log("\nall checks passed");
