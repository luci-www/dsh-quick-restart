"use strict";
/**
 * Minimal Win32 bindings used by dsh-quick-restart.
 *
 * The helper must not depend on cmd.exe, PowerShell, WMI or the tasklist /
 * taskkill console tools. DSH already ships koffi (its own native FFI layer),
 * so the few Win32 calls needed here are made directly:
 *
 *   • CreateProcessW + CREATE_BREAKAWAY_FROM_JOB — start the restart helper
 *     outside the app's kill-on-close Job Object;
 *   • EnumProcesses / QueryFullProcessImageNameW / OpenProcess — enumerate the
 *     processes of the app image;
 *   • TerminateProcess — terminate them.
 *
 * Koffi is loaded from an absolute directory path supplied by the Host (or by
 * --koffi for the detached helper). That avoids depending on how pnpm links
 * the plugin's own node_modules.
 */
const path = require("node:path");

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_TERMINATE = 0x0001;
const CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
const CREATE_NO_WINDOW = 0x08000000;
const MAX_PID_COUNT = 8192;

const cache = new Map();

function quoteWindowsArg(value) {
	if (value === "") return '""';
	if (!/[\s"]/u.test(value)) return value;
	let out = '"';
	let backslashes = 0;
	for (const ch of value) {
		if (ch === "\\") {
			backslashes += 1;
			continue;
		}
		if (ch === '"') {
			out += "\\".repeat(backslashes * 2 + 1) + '"';
			backslashes = 0;
			continue;
		}
		if (backslashes > 0) {
			out += "\\".repeat(backslashes);
			backslashes = 0;
		}
		out += ch;
	}
	out += "\\".repeat(backslashes * 2) + '"';
	return out;
}

function bind(koffiPath) {
	if (typeof koffiPath !== "string" || koffiPath === "") {
		throw new Error("koffi path is missing");
	}
	const resolved = path.resolve(koffiPath);
	const cached = cache.get(resolved);
	if (cached !== undefined) return cached;

	const koffi = require(resolved);
	const kernel32 = koffi.load("kernel32.dll");
	const psapi = koffi.load("psapi.dll");

	const EnumProcesses = psapi.func("bool __stdcall EnumProcesses(uint32_t *lpidProcess, uint32_t cb, _Out_ uint32_t *lpcbNeeded)");
	const QueryFullProcessImageNameW = kernel32.func("bool __stdcall QueryFullProcessImageNameW(void *hProcess, uint32_t dwFlags, _Out_ uint16_t *lpExeName, _Inout_ uint32_t *lpdwSize)");
	const OpenProcess = kernel32.func("void * __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)");
	const CloseHandle = kernel32.func("bool __stdcall CloseHandle(void *h)");
	const TerminateProcess = kernel32.func("bool __stdcall TerminateProcess(void *hProcess, uint32_t exitCode)");
	const GetLastError = kernel32.func("uint32_t __stdcall GetLastError()");
	const GetCurrentProcess = kernel32.func("void * __stdcall GetCurrentProcess()");
	const IsProcessInJob = kernel32.func("bool __stdcall IsProcessInJob(void *hProcess, void *hJob, _Out_ uint8_t *result)");
	const CreateProcessW = kernel32.func("bool __stdcall CreateProcessW(const char16_t *app, char16_t *cmdline, void *pa, void *ta, bool inherit, uint32_t flags, void *env, const char16_t *cwd, void *si, void *pi)");

	function lastError() {
		return GetLastError();
	}

	/**
	 * Every PID whose image basename matches `imageName` (case-insensitive).
	 * Returns an array of numbers. Throws when the native APIs themselves fail.
	 */
	function listProcesses(imageName) {
		const pidBuffer = Buffer.alloc(MAX_PID_COUNT * 4);
		const needed = [0];
		if (!EnumProcesses(pidBuffer, pidBuffer.length, needed)) {
			throw new Error(`EnumProcesses failed (error ${lastError()})`);
		}
		const count = Math.min(MAX_PID_COUNT, Math.floor(needed[0] / 4));
		const wanted = String(imageName).toLowerCase();
		const pids = [];
		for (let index = 0; index < count; index += 1) {
			const pid = pidBuffer.readUInt32LE(index * 4);
			if (pid === 0) continue;
			const handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
			if (!handle) continue;
			let imagePath = null;
			try {
				const nameBuffer = Buffer.alloc(4096);
				const size = [2048];
				if (QueryFullProcessImageNameW(handle, 0, nameBuffer, size)) {
					imagePath = nameBuffer.toString("utf16le", 0, size[0] * 2);
				}
			} finally {
				CloseHandle(handle);
			}
			if (imagePath === null) continue;
			if (path.win32.basename(imagePath).toLowerCase() === wanted) pids.push(pid);
		}
		return pids;
	}

	function terminate(pid) {
		const handle = OpenProcess(PROCESS_TERMINATE, false, pid);
		if (!handle) {
			return { ok: false, error: `OpenProcess(${pid}) failed (error ${lastError()})` };
		}
		let ok = false;
		let error = 0;
		try {
			ok = TerminateProcess(handle, 1);
			if (!ok) error = lastError();
		} finally {
			CloseHandle(handle);
		}
		return ok ? { ok: true, error: null } : { ok: false, error: `TerminateProcess(${pid}) failed (error ${error})` };
	}

	/** Diagnostic: is this process inside a Job Object? */
	function currentProcessInJob() {
		const result = [false];
		const ok = IsProcessInJob(GetCurrentProcess(), null, result);
		return { ok, inJob: result[0] === true };
	}

	/**
	 * Start `executable` with `args` outside the caller's Job Object using
	 * CREATE_BREAKAWAY_FROM_JOB. The child inherits the current environment and
	 * gets no console window. Returns {ok, pid} or {ok:false, error}.
	 */
	function launchBreakaway(options) {
		const executable = options.executable;
		const args = options.args ?? [];
		const cwd = options.cwd;
		if (typeof executable !== "string" || executable === "") {
			return { ok: false, error: "executable is missing" };
		}
		const commandLine = [executable, ...args].map(quoteWindowsArg).join(" ");
		// STARTUPINFOW is 104 bytes on x64; only cb + STARTF_USESHOWWINDOW +
		// wShowWindow are used. PROCESS_INFORMATION is 24 bytes (two handles and
		// two DWORDs); field offsets are 0 and 8 for the handles, 16 for pid.
		const startup = Buffer.alloc(104);
		startup.writeUInt32LE(104, 0);
		startup.writeUInt32LE(1, 60);
		startup.writeUInt16LE(0, 64);
		const processInfo = Buffer.alloc(24);
		const ok = CreateProcessW(
			executable,
			commandLine,
			null,
			null,
			false,
			CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW,
			null,
			cwd ?? null,
			startup,
			processInfo
		);
		if (!ok) {
			return { ok: false, error: `CreateProcessW failed (error ${lastError()})` };
		}
		const pid = processInfo.readUInt32LE(16);
		try {
			CloseHandle(processInfo.readBigUInt64LE(0));
			CloseHandle(processInfo.readBigUInt64LE(8));
		} catch {}
		return { ok: true, pid };
	}

	const api = { listProcesses, terminate, currentProcessInJob, launchBreakaway, quoteWindowsArg };
	cache.set(resolved, api);
	return api;
}

module.exports = { bind };
