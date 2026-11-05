/**
 * dsh-quick-restart — shared "is a NEWER update waiting to install?" helpers.
 *
 * Both halves need the same answer: the Host half (lib/index.js) decides between
 * 409 and launching the helper, and the detached helper (lib/restart-helper.cjs)
 * re-checks the marker immediately before it kills the app, because a download
 * can finish while it arms.
 *
 * WHY THIS MODULE EXISTS (measured 2026-11-05): v0.4.2 made the HOST half's
 * guard version-aware but left the helper at "marker exists => abort". The Host
 * therefore logged `ignoring stale update marker: pending v0.2.1-rc.5 <=
 * installed v0.2.1-rc.5` and launched the helper, which aborted ~380 ms later on
 * the very same leftover marker — every restart was a no-op while each half
 * looked correct in isolation. Two copies of one rule drift; this is the single
 * copy.
 *
 * CommonJS on purpose: lib/index.js imports it from ESM (Node's cjs-module-lexer
 * exposes the named exports) and restart-helper.cjs requires it directly.
 */
const { closeSync, openSync, readFileSync, readSync } = require("node:fs");
const { dirname, join } = require("node:path");

/**
 * Running desktop build version, read straight out of `<app>/resources/app.asar`.
 *
 * The Host runs under `ELECTRON_RUN_AS_NODE=1`, where Electron installs an fs
 * shim that treats every `*.asar` path as a DIRECTORY inside an archive, so a
 * plain `openSync(app.asar, "r")` throws `ENOENT, not found in …app.asar`
 * (measured). `process.noAsar = true` is the documented escape hatch that makes
 * the shim pass the call through to the real filesystem. The restart helper runs
 * under the same shim, so it gets the same treatment; under plain Node the
 * assignment is harmless and the file opens directly.
 */
function readAppVersion(exePath) {
	if (typeof exePath !== "string" || exePath === "") return null;
	const previousNoAsar = process.noAsar;
	process.noAsar = true;
	let fd = null;
	try {
		fd = openSync(join(dirname(exePath), "resources", "app.asar"), "r");
		const head = Buffer.alloc(16);
		readSync(fd, head, 0, 16, 0);
		const headerSize = head.readUInt32LE(12);
		const headerBuf = Buffer.alloc(headerSize);
		readSync(fd, headerBuf, 0, headerSize, 16);
		const entry = JSON.parse(headerBuf.toString("utf8"))?.files?.["package.json"];
		if (!entry || typeof entry.size !== "number") return null;
		const offset = Number(entry.offset);
		// Where the data section starts depends on how this archive was written:
		// the pickle payload length at [4] and the header-string length at [12]
		// disagree by whatever padding the packer chose, and that padding is NOT
		// always the 8-byte rest of headerSize (measured: 0.2.1-rc.3 needed
		// `16 + headerSize` because its headerSize was already 8-aligned, while
		// 0.2.1-rc.5 has headerSize % 8 === 4 and its data section still starts at
		// `16 + headerSize` — the old "round up to 8" formula then read 4 bytes
		// past the start and every parse failed, silently disabling this plugin's
		// update guard). So: probe the documented spellings, then a small
		// neighbourhood, and take the first base that yields a real version.
		const bases = [
			16 + headerSize,
			8 + head.readUInt32LE(4),
			16 + headerSize + ((8 - (headerSize % 8)) % 8)
		];
		for (const base of bases) {
			for (let delta = 0; delta <= 8; delta += 1) {
				const starts = delta === 0 ? [base] : [base - delta, base + delta];
				for (const start of starts) {
					if (start < 0) continue;
					try {
						const data = Buffer.alloc(entry.size);
						readSync(fd, data, 0, entry.size, start + offset);
						const version = JSON.parse(data.toString("utf8"))?.version;
						if (typeof version === "string" && /^\d/u.test(version)) return version;
					} catch {}
				}
			}
		}
		return null;
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {}
		}
		process.noAsar = previousNoAsar;
	}
}

/** Numeric-ish version compare; handles `1.2.3-rc.4` style prerelease tails. */
function compareVersion(left, right) {
	const a = String(left).split(/[.-]/u);
	const b = String(right).split(/[.-]/u);
	const length = Math.max(a.length, b.length);
	for (let index = 0; index < length; index += 1) {
		const x = a[index];
		const y = b[index];
		if (x === undefined && y === undefined) return 0;
		// A build that ran out of segments is the STABLE one and wins over a
		// prerelease tail ("0.2.1" > "0.2.1-rc.3"), but loses to a numeric
		// continuation ("0.2.1" < "0.2.1.1").
		if (x === undefined) return Number.isNaN(Number(y)) ? 1 : -1;
		if (y === undefined) return Number.isNaN(Number(x)) ? -1 : 1;
		const nx = Number(x);
		const ny = Number(y);
		if (Number.isNaN(nx) || Number.isNaN(ny)) {
			if (x !== y) return x < y ? -1 : 1;
			continue;
		}
		if (nx !== ny) return nx < ny ? -1 : 1;
	}
	return 0;
}

/**
 * Pending update identity, or null when none is waiting to install.
 * `stale: true` means the marker only describes the build that is already
 * running (a leftover electron-updater never deletes), so it must not block a
 * restart. `stale: false` means it really is newer. `stale: null` means the two
 * versions could not be compared.
 */
function pendingUpdate(markerPath, exePath) {
	try {
		const raw = readFileSync(markerPath, "utf8");
		const parsed = JSON.parse(raw);
		const fileName = typeof parsed?.fileName === "string" ? parsed.fileName : "";
		const version = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/u.exec(fileName)?.[1] ?? null;
		const currentVersion = readAppVersion(exePath);
		// Tri-state on purpose: `true` = marker describes the build already running
		// (a leftover, must not block), `false` = the marker really is newer, and
		// `null` = we could not read the installed version at all. Unknown must NOT
		// be treated as "newer": that is how a single asar-layout change turned the
		// restart button into a permanent dead end (measured 2026-10-30).
		const stale =
			version === null || currentVersion === null
				? null
				: compareVersion(version, currentVersion) <= 0;
		return { version, fileName, path: markerPath, currentVersion, stale };
	} catch {
		return null;
	}
}

/**
 * True ONLY when the marker names a build strictly newer than the running one.
 * Everything else — no marker, an unreadable marker, an unreadable installed
 * version, a leftover marker for the build already running — must let the
 * restart through. A version we cannot read must never brick the button
 * (v0.4.8), and a leftover marker must never silently turn every restart into a
 * no-op (v0.4.9).
 */
function shouldAbortForPendingUpdate(pending) {
	return pending !== null && pending.stale === false;
}

module.exports = { compareVersion, pendingUpdate, readAppVersion, shouldAbortForPendingUpdate };
