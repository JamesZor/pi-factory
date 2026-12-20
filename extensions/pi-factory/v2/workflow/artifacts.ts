/**
 * E5-03: Confined, validated, atomically published workflow artifact store.
 *
 * Implements the E5-01 `ArtifactStore` contract for project-local workflows without
 * modifying legacy `GraphExecutor.isHandleIntact` behavior.
 *
 * Construction for E5-04/E5-05/E5-06/E5-07 integration:
 * ```ts
 * import { createFileArtifactStore } from "./artifacts.ts";
 * const artifacts = createFileArtifactStore({ flowId, rootDir, maxArtifactBytes });
 * ```
 *
 * On-disk layout under `<rootDir>`:
 * - `<flowId>/published/<publishDir>/payload/<port>` — immutable validated artifact bytes
 * - `<flowId>/published/<publishDir>/manifest.json`  — flow/attempt/port/hash/size manifest
 * - `<flowId>/.tmp/<publishDir>/`                    — transient staging dir before atomic rename
 *
 * Security invariants:
 * - Relative POSIX paths only; rejects traversal, absolute paths, control chars, backslashes, `.git`.
 * - Walks every directory component with `lstatSync` + `O_DIRECTORY | O_NOFOLLOW`, opens files with
 *   `O_NOFOLLOW | O_NONBLOCK`, and verifies the opened descriptor's canonical path via `/proc/self/fd/<fd>`
 *   (failing closed when the platform/environment does not support those checks).
 * - Rejects overlap in either direction (including symlinked parent aliases) between `rootDir` and
 *   attempt/staging directories before publication or consumption.
 * - Rejects symlinks (even intra-directory), directories, FIFOs, sockets, devices, and hardlinks (`nlink !== 1`).
 * - Enforces bounded streaming reads (`maxBytes + 1` cap) and compares `fstat`/`lstat` `dev`+`ino`.
 * - Validates declared ports, exact `ArtifactKind`, byte limits, optional format, and strict `VerdictRef`.
 * - Publishes output sets atomically via a single directory `renameSync` only after full validation.
 * - Rejects cross-flow paths and `.tmp` paths before any filesystem probe.
 * - Rechecks manifest, flow binding, size, SHA-256, `summary`, and `VerdictRef` schema on every verify/read/stage.
 *
 * Crash leftovers and cleanup responsibility:
 * - On an in-process error before `renameSync`, a call removes only its own UUID-named temp directory
 *   after verifying `(dev, ino)` ownership (never following symlinks or touching sibling dirs).
 * - Process crashes before `renameSync` may leave `<rootDir>/<flowId>/.tmp/<attemptPrefix>-<uuid>/` or
 *   `<attemptDir>/.inputs-tmp-<uuid>/`. This store deliberately does NOT auto-sweep `.tmp/`, `.inputs-tmp-*`,
 *   or `published/` because it lacks process-liveness, attempt-ownership, and checkpoint-reachability evidence.
 * - Crash leftovers can never be reused: every publish/stage creates a fresh UUID directory, and
 *   verify/read/stage reject any handle referencing `.tmp/`.
 * - Safe cleanup is the manager's responsibility (E5-04/E5-07): remove `.tmp/*` and `.inputs-tmp-*` only
 *   after confirming no live process or attempt owns them, and reclaim `published/*` only after confirming
 *   no persisted checkpoint or attempt record references them.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ARTIFACT_KINDS, PORT_NAME_PATTERN } from "../graph/validator.ts";
import { canonicalJson, type ArtifactFormat } from "../types.ts";
import {
	DEFAULT_MAX_ARTIFACT_BYTES,
	MAX_ARTIFACT_BYTES_LIMIT,
	isCustomArtifactKind,
	isPositiveBoundedInt,
	isVerdictRef,
	type ArtifactErrorCode,
	type ArtifactHandle,
	type ArtifactKind,
	type ArtifactStore,
	type ArtifactTypeSpec,
	type ArtifactValidationError,
	type VerdictRef,
} from "./contracts.ts";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_ID_LENGTH = 512;
const MAX_SEGMENT_LENGTH = 128;
const MAX_PORT_LENGTH = 128;
const MAX_ATTEMPT_PREFIX_LENGTH = 40;
const MANIFEST_FILE = "manifest.json";
const PUBLISHED_DIR = "published";
const PAYLOAD_DIR = "payload";
const TEMP_DIR = ".tmp";
const INPUTS_DIR = "inputs";

const O_NOFOLLOW = fs.constants.O_NOFOLLOW;
const O_NONBLOCK = fs.constants.O_NONBLOCK;
const O_DIRECTORY = fs.constants.O_DIRECTORY;
const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0);
const OPEN_DIR_FLAGS = fs.constants.O_RDONLY | (O_DIRECTORY ?? 0) | (O_NOFOLLOW ?? 0);
const OPEN_WRITE_NEW_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (O_NOFOLLOW ?? 0);

const VALID_FORMATS = new Set<string>(["json", "text", "binary"]);
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export interface FileArtifactStoreOptions {
	/** Run identifier owning all artifacts written to and consumed from this store. */
	flowId: string;
	/** Runtime directory under which flow-scoped artifacts are confined. */
	rootDir: string;
	/** Hard upper bound on any single artifact size in bytes (defaults to DEFAULT_MAX_ARTIFACT_BYTES). */
	maxArtifactBytes?: number;
	/** Optional clock override returning an ISO timestamp for manifest metadata. */
	now?: () => string;
}

export interface PublishArtifactInput {
	port: string;
	kind: ArtifactKind;
	id: string;
	data: Uint8Array | string | VerdictRef;
	artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
	defaultMaxBytes?: number;
	summary?: string;
	attemptId?: string;
	nodeKey?: string;
}

interface ManifestArtifactEntry {
	kind: ArtifactKind;
	id: string;
	path: string;
	sha256: string;
	bytes: number;
	summary?: string;
}

interface PublishedManifest {
	v: 1;
	flowId: string;
	attemptId: string;
	nodeKey: string;
	publishedAt: string;
	artifacts: Record<string, ManifestArtifactEntry>;
}

interface ParsedHandlePath {
	flowId: string;
	publishDir: string;
	port: string;
}

interface PreparedOutput {
	port: string;
	kind: ArtifactKind;
	id: string;
	relPath: string;
	sha256: string;
	bytes: number;
	summary?: string;
	verdict?: VerdictRef;
}

interface StagedInputEntry {
	port: string;
	fileName: string;
	bytes: Uint8Array;
}

function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

function setOwn<V>(obj: Record<string, V>, key: string, value: V): void {
	Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code: ArtifactErrorCode, message: string, port?: string): ArtifactValidationError {
	return port === undefined ? { ok: false, code, message } : { ok: false, code, message, port };
}

function errnoCode(error: unknown): string | undefined {
	return error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isSafeSegment(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= MAX_SEGMENT_LENGTH &&
		SAFE_SEGMENT_PATTERN.test(value) &&
		!value.includes("..")
	);
}

function isSafePortName(port: unknown): port is string {
	return typeof port === "string" && port.length > 0 && port.length <= MAX_PORT_LENGTH && PORT_NAME_PATTERN.test(port);
}

/** True when `kind` is a built-in artifact kind or a valid project-local `x-*` kind. */
export function isValidArtifactKind(kind: unknown): kind is ArtifactKind {
	return (ARTIFACT_KINDS as readonly unknown[]).includes(kind) || isCustomArtifactKind(kind);
}

function splitConfinedPath(relPath: unknown, port?: string): { ok: true; segments: string[] } | ArtifactValidationError {
	if (typeof relPath !== "string" || relPath.length === 0) {
		return fail("path_escape", "path must be a non-empty relative POSIX string", port);
	}
	if (CONTROL_CHAR_PATTERN.test(relPath)) {
		return fail("path_escape", "path must not contain control characters", port);
	}
	if (relPath.includes("\\")) {
		return fail("path_escape", "path must use POSIX '/' separators only", port);
	}
	if (relPath.startsWith("/") || relPath.endsWith("/") || WINDOWS_DRIVE_PATTERN.test(relPath)) {
		return fail("path_escape", "path must be relative and must not end with '/'", port);
	}
	const segments = relPath.split("/");
	for (const seg of segments) {
		if (seg.length === 0 || seg === "." || seg === "..") {
			return fail("path_escape", "path must not contain empty, '.', or '..' segments", port);
		}
		if (seg.toLowerCase() === ".git") {
			return fail("path_escape", "path must not reference '.git'", port);
		}
	}
	return { ok: true, segments };
}

function parseStorePath(segments: string[]): ParsedHandlePath | undefined {
	if (segments.length !== 5) return undefined;
	const [flowId, pub, publishDir, payload, port] = segments;
	if (pub !== PUBLISHED_DIR || payload !== PAYLOAD_DIR) return undefined;
	if (!isSafeSegment(flowId) || !isSafeSegment(publishDir) || !isSafePortName(port)) return undefined;
	return { flowId, publishDir, port };
}

function checkConfinementPlatformSupport(port?: string): ArtifactValidationError | undefined {
	if (process.platform !== "linux") {
		return fail("io_error", "confined descriptor verification is unsupported on this platform", port);
	}
	if (!O_NOFOLLOW || !O_DIRECTORY || !O_NONBLOCK) {
		return fail("io_error", "platform does not support required O_NOFOLLOW/O_DIRECTORY/O_NONBLOCK flags", port);
	}
	return undefined;
}

function readFdPath(fd: number, port?: string): { ok: true; fdPath: string } | ArtifactValidationError {
	const unsupported = checkConfinementPlatformSupport(port);
	if (unsupported) return unsupported;
	try {
		return { ok: true, fdPath: fs.readlinkSync(`/proc/self/fd/${fd}`) };
	} catch (error) {
		return fail("io_error", `failed to verify opened descriptor confinement: ${errorMessage(error)}`, port);
	}
}

function isSameOrInside(child: string, parent: string): boolean {
	if (child === parent) return true;
	const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
	return child.startsWith(prefix);
}

function pathsOverlap(a: string, b: string): boolean {
	return isSameOrInside(a, b) || isSameOrInside(b, a);
}

function resolveCanonicalPath(targetPath: string): { ok: true; canonical: string } | ArtifactValidationError {
	const abs = path.resolve(targetPath);
	const tail: string[] = [];
	let current = abs;
	while (true) {
		let st: fs.Stats | undefined;
		try {
			st = fs.lstatSync(current, { throwIfNoEntry: false });
		} catch (error) {
			return fail("io_error", `failed to inspect path '${current}': ${errorMessage(error)}`);
		}
		if (st) {
			if (st.isSymbolicLink()) {
				try {
					const realAncestor = fs.realpathSync(current);
					return { ok: true, canonical: tail.length === 0 ? realAncestor : path.join(realAncestor, ...tail) };
				} catch (error) {
					const code = errnoCode(error);
					if (code === "ENOENT" || code === "ELOOP") {
						return fail("symlink", `unresolvable symlink while checking path '${targetPath}'`);
					}
					return fail("io_error", `failed to resolve symlink '${current}': ${errorMessage(error)}`);
				}
			}
			let realAncestor: string;
			try {
				realAncestor = fs.realpathSync(current);
			} catch (error) {
				const code = errnoCode(error);
				if (code === "ELOOP") {
					return fail("symlink", `symlink loop while resolving '${targetPath}'`);
				}
				return fail("io_error", `failed to resolve path '${current}': ${errorMessage(error)}`);
			}
			return { ok: true, canonical: tail.length === 0 ? realAncestor : path.join(realAncestor, ...tail) };
		}
		const parent = path.dirname(current);
		if (parent === current) {
			return fail("io_error", `cannot resolve ancestor for '${targetPath}'`);
		}
		tail.unshift(path.basename(current));
		current = parent;
	}
}

function checkNoRootOverlap(rootDir: string, attemptDir: string, label: string): ArtifactValidationError | undefined {
	const rootRes = resolveCanonicalPath(rootDir);
	if (!rootRes.ok) return rootRes;
	const attemptRes = resolveCanonicalPath(attemptDir);
	if (!attemptRes.ok) return attemptRes;
	if (pathsOverlap(rootRes.canonical, attemptRes.canonical)) {
		return fail("path_escape", `${label} must not overlap artifact store rootDir`);
	}
	return undefined;
}

function removeOwnCreatedTempDir(dirPath: string, expectedStat: fs.Stats | undefined): void {
	if (!expectedStat) return;
	try {
		const current = fs.lstatSync(dirPath, { throwIfNoEntry: false });
		if (!current || current.isSymbolicLink() || !current.isDirectory()) return;
		if (current.dev !== expectedStat.dev || current.ino !== expectedStat.ino) return;
		fs.rmSync(dirPath, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup of this call's own unpublished staging dir only.
	}
}

function openConfinedDirFd(
	dirPath: string,
	expectedDev: number,
	expectedIno: number,
	expectedRealDir: string,
	missingCode: ArtifactErrorCode,
	label: string,
	port?: string,
): { ok: true; fd: number } | ArtifactValidationError {
	const unsupported = checkConfinementPlatformSupport(port);
	if (unsupported) return unsupported;
	let fd: number;
	try {
		fd = fs.openSync(dirPath, OPEN_DIR_FLAGS);
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ELOOP") return fail("symlink", `symlinked directory rejected: ${label}`, port);
		if (code === "ENOENT") return fail(missingCode, `missing directory: ${label}`, port);
		if (code === "ENOTDIR") return fail("not_regular_file", `non-directory path component rejected: ${label}`, port);
		return fail("io_error", `failed to open directory '${label}': ${errorMessage(error)}`, port);
	}
	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isDirectory()) {
			fs.closeSync(fd);
			return fail("not_regular_file", `opened target is not a directory: ${label}`, port);
		}
		if (fst.dev !== expectedDev || fst.ino !== expectedIno) {
			fs.closeSync(fd);
			return fail("path_escape", `directory changed while opening: ${label}`, port);
		}
		const fdPathRes = readFdPath(fd, port);
		if (!fdPathRes.ok) {
			fs.closeSync(fd);
			return fdPathRes;
		}
		if (fdPathRes.fdPath !== expectedRealDir) {
			fs.closeSync(fd);
			return fail("path_escape", `opened directory does not match expected confined path: ${label}`, port);
		}
		return { ok: true, fd };
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {
			// ignore close error on failure path
		}
		return fail("io_error", `failed to inspect directory '${label}': ${errorMessage(error)}`, port);
	}
}

function checkBaseDir(
	baseDir: string,
	createIfMissing: boolean,
): { ok: true; realDir: string; dev: number; ino: number } | ArtifactValidationError {
	const unsupported = checkConfinementPlatformSupport();
	if (unsupported) return unsupported;
	let st = fs.lstatSync(baseDir, { throwIfNoEntry: false });
	if (!st) {
		if (!createIfMissing) return fail("missing_output", `directory does not exist: ${baseDir}`);
		try {
			fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
		} catch (error) {
			return fail("io_error", `failed to create directory '${baseDir}': ${errorMessage(error)}`);
		}
		st = fs.lstatSync(baseDir, { throwIfNoEntry: false });
		if (!st) return fail("io_error", `directory missing after creation: ${baseDir}`);
	}
	if (st.isSymbolicLink()) return fail("symlink", `directory must not be a symlink: ${baseDir}`);
	if (!st.isDirectory()) return fail("not_regular_file", `path is not a directory: ${baseDir}`);
	let realDir: string;
	try {
		realDir = fs.realpathSync(baseDir);
	} catch (error) {
		return fail("io_error", `failed to resolve directory '${baseDir}': ${errorMessage(error)}`);
	}
	const baseFdRes = openConfinedDirFd(baseDir, st.dev, st.ino, realDir, "missing_output", baseDir);
	if (!baseFdRes.ok) return baseFdRes;
	fs.closeSync(baseFdRes.fd);
	return { ok: true, realDir, dev: st.dev, ino: st.ino };
}

function ensureConfinedDir(
	baseDir: string,
	segments: string[],
	port?: string,
): { ok: true; dirPath: string } | ArtifactValidationError {
	const base = checkBaseDir(baseDir, true);
	if (!base.ok) return port === undefined ? base : fail(base.code, base.message, port);
	let current = baseDir;
	let expectedReal = base.realDir;
	for (const seg of segments) {
		current = path.join(current, seg);
		expectedReal = path.join(expectedReal, seg);
		let st = fs.lstatSync(current, { throwIfNoEntry: false });
		if (!st) {
			try {
				fs.mkdirSync(current, { mode: 0o700 });
			} catch (error) {
				const code = errnoCode(error);
				if (code !== "EEXIST") {
					return fail("io_error", `failed to create directory '${current}': ${errorMessage(error)}`, port);
				}
			}
			st = fs.lstatSync(current, { throwIfNoEntry: false });
			if (!st) return fail("io_error", `directory missing after creation: ${current}`, port);
		}
		if (st.isSymbolicLink()) return fail("symlink", `symlinked directory component rejected: ${seg}`, port);
		if (!st.isDirectory()) return fail("not_regular_file", `non-directory path component rejected: ${seg}`, port);
		const dirFdRes = openConfinedDirFd(current, st.dev, st.ino, expectedReal, "io_error", seg, port);
		if (!dirFdRes.ok) return dirFdRes;
		fs.closeSync(dirFdRes.fd);
	}
	return { ok: true, dirPath: current };
}

function openConfinedRegularFile(
	baseDir: string,
	segments: string[],
	missingCode: ArtifactErrorCode,
	port?: string,
): { ok: true; fd: number; size: number; filePath: string } | ArtifactValidationError {
	const unsupported = checkConfinementPlatformSupport(port);
	if (unsupported) return unsupported;
	const base = checkBaseDir(baseDir, false);
	if (!base.ok) {
		const code = base.code === "missing_output" ? missingCode : base.code;
		return fail(code, base.message, port);
	}
	const baseFdRes = openConfinedDirFd(baseDir, base.dev, base.ino, base.realDir, missingCode, baseDir, port);
	if (!baseFdRes.ok) return baseFdRes;

	const ancestors: Array<{ path: string; seg: string; dev: number; ino: number }> = [];
	try {
		let current = baseDir;
		let expectedReal = base.realDir;
		for (let i = 0; i < segments.length - 1; i++) {
			const seg = segments[i]!;
			current = path.join(current, seg);
			expectedReal = path.join(expectedReal, seg);
			const st = fs.lstatSync(current, { throwIfNoEntry: false });
			if (!st) return fail(missingCode, `missing directory component '${seg}'`, port);
			if (st.isSymbolicLink()) return fail("symlink", `symlinked directory component rejected: '${seg}'`, port);
			if (!st.isDirectory()) return fail("not_regular_file", `non-directory path component rejected: '${seg}'`, port);
			const dirFdRes = openConfinedDirFd(current, st.dev, st.ino, expectedReal, missingCode, seg, port);
			if (!dirFdRes.ok) return dirFdRes;
			fs.closeSync(dirFdRes.fd);
			ancestors.push({ path: current, seg, dev: st.dev, ino: st.ino });
		}
		const leaf = segments[segments.length - 1]!;
		const filePath = path.join(current, leaf);
		const expectedFileReal = path.join(expectedReal, leaf);
		const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
		if (!lst) return fail(missingCode, `missing file '${segments.join("/")}'`, port);
		if (lst.isSymbolicLink()) return fail("symlink", `symlinked file rejected: '${segments.join("/")}'`, port);
		if (!lst.isFile()) return fail("not_regular_file", `non-regular file rejected: '${segments.join("/")}'`, port);

		let fd: number;
		try {
			fd = fs.openSync(filePath, OPEN_READ_FLAGS);
		} catch (error) {
			const code = errnoCode(error);
			if (code === "ELOOP") return fail("symlink", `symlink rejected on open: '${segments.join("/")}'`, port);
			if (code === "ENOENT") return fail(missingCode, `missing file '${segments.join("/")}'`, port);
			if (code === "EISDIR") return fail("not_regular_file", `directory rejected on open: '${segments.join("/")}'`, port);
			return fail("io_error", `failed to open '${segments.join("/")}': ${errorMessage(error)}`, port);
		}

		try {
			const fst = fs.fstatSync(fd);
			if (!fst.isFile()) {
				fs.closeSync(fd);
				return fail("not_regular_file", `opened target is not a regular file: '${segments.join("/")}'`, port);
			}
			if (fst.dev !== lst.dev || fst.ino !== lst.ino) {
				fs.closeSync(fd);
				return fail("not_regular_file", `file changed while opening: '${segments.join("/")}'`, port);
			}
			if (fst.nlink !== 1) {
				fs.closeSync(fd);
				return fail("not_regular_file", `hard-linked file rejected (nlink=${fst.nlink}): '${segments.join("/")}'`, port);
			}
			// Verify the *opened descriptor* itself remains confined at the exact expected path;
			// never re-resolve the original pathname (which can be swapped back before checking).
			const fdPathRes = readFdPath(fd, port);
			if (!fdPathRes.ok) {
				fs.closeSync(fd);
				return fdPathRes;
			}
			if (fdPathRes.fdPath !== expectedFileReal) {
				fs.closeSync(fd);
				return fail("path_escape", `opened descriptor does not remain confined to expected path: '${segments.join("/")}'`, port);
			}
			const baseAfter = fs.fstatSync(baseFdRes.fd);
			const basePathAfter = readFdPath(baseFdRes.fd, port);
			if (!basePathAfter.ok) {
				fs.closeSync(fd);
				return basePathAfter;
			}
			if (baseAfter.dev !== base.dev || baseAfter.ino !== base.ino || basePathAfter.fdPath !== base.realDir) {
				fs.closeSync(fd);
				return fail("path_escape", `base directory changed while opening: '${segments.join("/")}'`, port);
			}
			for (const anc of ancestors) {
				const stAfter = fs.lstatSync(anc.path, { throwIfNoEntry: false });
				if (!stAfter || stAfter.isSymbolicLink() || !stAfter.isDirectory() || stAfter.dev !== anc.dev || stAfter.ino !== anc.ino) {
					fs.closeSync(fd);
					return fail("path_escape", `ancestor directory changed while opening: '${anc.seg}'`, port);
				}
			}
			return { ok: true, fd, size: fst.size, filePath };
		} catch (error) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close error on failure path
			}
			return fail("io_error", `failed to inspect '${segments.join("/")}': ${errorMessage(error)}`, port);
		}
	} finally {
		fs.closeSync(baseFdRes.fd);
	}
}

function readBoundedFd(
	fd: number,
	expectedSize: number,
	maxBytes: number,
	collectBytes: boolean,
	port?: string,
): { ok: true; total: number; sha256: string; bytes?: Uint8Array } | ArtifactValidationError {
	if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
		return fail("size_exceeded", "file size is invalid", port);
	}
	if (expectedSize > maxBytes) {
		return fail("size_exceeded", `artifact size ${expectedSize} exceeds limit ${maxBytes}`, port);
	}
	const hash = createHash("sha256");
	const chunks: Buffer[] = [];
	const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, maxBytes + 1)));
	let total = 0;

	while (true) {
		const remainingBudget = maxBytes - total;
		const toRead = Math.min(scratch.byteLength, remainingBudget + 1);
		let read: number;
		try {
			read = fs.readSync(fd, scratch, 0, toRead, null);
		} catch (error) {
			return fail("io_error", `failed reading artifact: ${errorMessage(error)}`, port);
		}
		if (read === 0) break;
		total += read;
		if (total > maxBytes) {
			return fail("size_exceeded", `artifact exceeded limit ${maxBytes} while reading`, port);
		}
		const slice = scratch.subarray(0, read);
		hash.update(slice);
		if (collectBytes) chunks.push(Buffer.from(slice));
	}

	if (total !== expectedSize) {
		return fail("hash_mismatch", `artifact size changed during read (expected ${expectedSize}, read ${total})`, port);
	}
	const bytes = collectBytes ? new Uint8Array(Buffer.concat(chunks, total)) : undefined;
	return { ok: true, total, sha256: hash.digest("hex"), bytes };
}

function writeAllSync(fd: number, data: Uint8Array): void {
	let offset = 0;
	while (offset < data.byteLength) {
		const written = fs.writeSync(fd, data, offset, data.byteLength - offset);
		if (written <= 0) throw new Error("short write returned 0 bytes");
		offset += written;
	}
}

function writeNewFileSync(filePath: string, data: Uint8Array): void {
	const fd = fs.openSync(filePath, OPEN_WRITE_NEW_FLAGS, 0o600);
	try {
		writeAllSync(fd, data);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function copyBoundedFdToNewFile(
	srcFd: number,
	expectedSize: number,
	maxBytes: number,
	dstPath: string,
	collectBytes: boolean,
	port?: string,
): { ok: true; total: number; sha256: string; bytes?: Uint8Array } | ArtifactValidationError {
	if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
		return fail("size_exceeded", "file size is invalid", port);
	}
	if (expectedSize > maxBytes) {
		return fail("size_exceeded", `artifact size ${expectedSize} exceeds limit ${maxBytes}`, port);
	}

	let dstFd: number;
	try {
		dstFd = fs.openSync(dstPath, OPEN_WRITE_NEW_FLAGS, 0o600);
	} catch (error) {
		return fail("io_error", `failed to create staging file: ${errorMessage(error)}`, port);
	}

	const hash = createHash("sha256");
	const chunks: Buffer[] = [];
	const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, maxBytes + 1)));
	let total = 0;

	try {
		while (true) {
			const remainingBudget = maxBytes - total;
			const toRead = Math.min(scratch.byteLength, remainingBudget + 1);
			const read = fs.readSync(srcFd, scratch, 0, toRead, null);
			if (read === 0) break;
			total += read;
			if (total > maxBytes) {
				return fail("size_exceeded", `artifact exceeded limit ${maxBytes} while reading`, port);
			}
			const slice = scratch.subarray(0, read);
			hash.update(slice);
			writeAllSync(dstFd, slice);
			if (collectBytes) chunks.push(Buffer.from(slice));
		}
		if (total !== expectedSize) {
			return fail("hash_mismatch", `artifact size changed during read (expected ${expectedSize}, read ${total})`, port);
		}
		fs.fsyncSync(dstFd);
		const bytes = collectBytes ? new Uint8Array(Buffer.concat(chunks, total)) : undefined;
		return { ok: true, total, sha256: hash.digest("hex"), bytes };
	} catch (error) {
		return fail("io_error", `failed while staging artifact: ${errorMessage(error)}`, port);
	} finally {
		fs.closeSync(dstFd);
	}
}

function fsyncDirBestEffort(dirPath: string): void {
	let fd: number | undefined;
	try {
		fd = fs.openSync(dirPath, fs.constants.O_RDONLY | O_NOFOLLOW);
		fs.fsyncSync(fd);
	} catch (error) {
		const code = errnoCode(error);
		if (code !== "EINVAL" && code !== "EBADF" && code !== "EPERM" && code !== "EROFS") {
			throw error;
		}
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close error
			}
		}
	}
}

function parseAndValidateVerdict(bytes: Uint8Array, port?: string): { ok: true; verdict: VerdictRef } | ArtifactValidationError {
	let text: string;
	try {
		text = utf8FatalDecoder.decode(bytes);
	} catch {
		return fail("invalid_verdict", "VerdictRef payload must be valid UTF-8", port);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return fail("invalid_verdict", "VerdictRef payload must be valid JSON", port);
	}
	if (!isVerdictRef(parsed)) {
		return fail("invalid_verdict", "VerdictRef payload failed schema validation", port);
	}
	try {
		canonicalJson(parsed);
	} catch {
		return fail("invalid_verdict", "VerdictRef payload is not canonically serializable", port);
	}
	return { ok: true, verdict: parsed };
}

function validateArtifactFormat(bytes: Uint8Array, format: ArtifactFormat | undefined, port?: string): ArtifactValidationError | undefined {
	if (format === undefined || format === "binary") return undefined;
	let text: string;
	try {
		text = utf8FatalDecoder.decode(bytes);
	} catch {
		return fail("invalid_handle", `artifact on port '${port ?? "?"}' must be valid UTF-8 for format '${format}'`, port);
	}
	if (format === "json") {
		try {
			JSON.parse(text);
		} catch {
			return fail("invalid_handle", `artifact on port '${port ?? "?"}' must be valid JSON for format 'json'`, port);
		}
	}
	return undefined;
}

function resolveTypeSpec(
	kind: ArtifactKind,
	artifactTypes: Readonly<Record<string, ArtifactTypeSpec>> | undefined,
	defaultMaxBytes: number,
	storeMaxBytes: number,
	port?: string,
): { ok: true; maxBytes: number; format?: ArtifactFormat } | ArtifactValidationError {
	if (!isPositiveBoundedInt(defaultMaxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
		return fail("size_exceeded", `defaultMaxBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`, port);
	}
	const typeSpec = artifactTypes && hasOwn(artifactTypes, kind) ? artifactTypes[kind] : undefined;
	if (typeSpec === undefined) {
		return { ok: true, maxBytes: Math.min(defaultMaxBytes, storeMaxBytes) };
	}
	if (!isPlainRecord(typeSpec)) {
		return fail("invalid_handle", `artifact type specification for '${kind}' must be an object`, port);
	}
	if (!isPositiveBoundedInt(typeSpec.maxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
		return fail("size_exceeded", `artifactTypes['${kind}'].maxBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`, port);
	}
	if (typeSpec.format !== undefined && (typeof typeSpec.format !== "string" || !VALID_FORMATS.has(typeSpec.format))) {
		return fail("invalid_handle", `artifactTypes['${kind}'].format must be 'json', 'text', or 'binary'`, port);
	}
	return {
		ok: true,
		maxBytes: Math.min(typeSpec.maxBytes, storeMaxBytes),
		format: typeSpec.format as ArtifactFormat | undefined,
	};
}

function stagedFileName(port: string, kind: ArtifactKind, format?: ArtifactFormat): string {
	if (kind === "VerdictRef" || format === "json") return `${port}.json`;
	if (format === "text") return `${port}.txt`;
	return `${port}.bin`;
}

function validateHandleShape(
	handle: unknown,
	expectedKind: ArtifactKind,
	maxBytes: number,
): { ok: true; handle: ArtifactHandle; segments: string[] } | ArtifactValidationError {
	if (!isPlainRecord(handle)) return fail("invalid_handle", "artifact handle must be a plain object");
	if (!hasOwn(handle, "kind") || !hasOwn(handle, "id") || !hasOwn(handle, "sha256")) {
		return fail("invalid_handle", "artifact handle must define own properties: kind, id, sha256");
	}
	if (!isValidArtifactKind(handle.kind)) {
		return fail("bad_kind", `invalid artifact handle kind '${String(handle.kind)}'`);
	}
	if (handle.kind !== expectedKind) {
		return fail("bad_kind", `artifact handle kind '${handle.kind}' does not match expected '${expectedKind}'`);
	}
	if (typeof handle.id !== "string" || handle.id.length === 0 || handle.id.length > MAX_ID_LENGTH || handle.id.includes("\0")) {
		return fail("invalid_handle", "artifact handle id must be a non-empty bounded string");
	}
	if (typeof handle.sha256 !== "string" || !SHA256_HEX_PATTERN.test(handle.sha256)) {
		return fail("invalid_handle", "artifact handle sha256 must be 64 lowercase hex characters");
	}
	if (!hasOwn(handle, "path") || typeof handle.path !== "string" || handle.path.length === 0) {
		return fail("invalid_handle", "artifact handle path is required for confined store verification");
	}
	if (hasOwn(handle, "bytes") && handle.bytes !== undefined) {
		if (typeof handle.bytes !== "number" || !Number.isSafeInteger(handle.bytes) || handle.bytes < 0) {
			return fail("invalid_handle", "artifact handle bytes must be a non-negative safe integer");
		}
		if (handle.bytes > maxBytes) {
			return fail("size_exceeded", `artifact handle bytes ${handle.bytes} exceeds limit ${maxBytes}`);
		}
	}
	if (hasOwn(handle, "summary") && handle.summary !== undefined && typeof handle.summary !== "string") {
		return fail("invalid_handle", "artifact handle summary must be a string");
	}
	const split = splitConfinedPath(handle.path);
	if (!split.ok) return split;
	return { ok: true, handle: handle as unknown as ArtifactHandle, segments: split.segments };
}

function parseManifest(bytes: Uint8Array): { ok: true; manifest: PublishedManifest } | ArtifactValidationError {
	let text: string;
	try {
		text = utf8FatalDecoder.decode(bytes);
	} catch {
		return fail("invalid_handle", "artifact manifest is not valid UTF-8");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return fail("invalid_handle", "artifact manifest is not valid JSON");
	}
	if (!isPlainRecord(parsed) || parsed.v !== 1) {
		return fail("invalid_handle", "artifact manifest must be a v1 object");
	}
	if (
		typeof parsed.flowId !== "string" ||
		typeof parsed.attemptId !== "string" ||
		parsed.attemptId.length === 0 ||
		typeof parsed.nodeKey !== "string" ||
		parsed.nodeKey.length === 0 ||
		typeof parsed.publishedAt !== "string" ||
		!isPlainRecord(parsed.artifacts)
	) {
		return fail("invalid_handle", "artifact manifest is missing required fields");
	}
	return { ok: true, manifest: parsed as unknown as PublishedManifest };
}

function validateManifestEntry(entry: unknown): entry is ManifestArtifactEntry {
	return (
		isPlainRecord(entry) &&
		hasOwn(entry, "kind") &&
		hasOwn(entry, "id") &&
		hasOwn(entry, "path") &&
		hasOwn(entry, "sha256") &&
		hasOwn(entry, "bytes") &&
		isValidArtifactKind(entry.kind) &&
		typeof entry.id === "string" &&
		entry.id.length > 0 &&
		typeof entry.path === "string" &&
		entry.path.length > 0 &&
		typeof entry.sha256 === "string" &&
		SHA256_HEX_PATTERN.test(entry.sha256) &&
		typeof entry.bytes === "number" &&
		Number.isSafeInteger(entry.bytes) &&
		entry.bytes >= 0 &&
		(!hasOwn(entry, "summary") || entry.summary === undefined || typeof entry.summary === "string")
	);
}

/**
 * Confined, manifest-verified filesystem implementation of `ArtifactStore`.
 */
export class FileArtifactStore implements ArtifactStore {
	readonly flowId: string;
	readonly rootDir: string;
	readonly maxArtifactBytes: number;
	private readonly now: () => string;

	constructor(options: FileArtifactStoreOptions) {
		if (!isSafeSegment(options.flowId)) {
			throw new TypeError(`Invalid flowId '${String(options.flowId)}': must match safe single path segment`);
		}
		if (typeof options.rootDir !== "string" || options.rootDir.length === 0 || options.rootDir.includes("\0")) {
			throw new TypeError("Invalid rootDir: must be a non-empty path without NUL bytes");
		}
		const maxBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
		if (!isPositiveBoundedInt(maxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
			throw new RangeError(`maxArtifactBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`);
		}
		this.flowId = options.flowId;
		this.rootDir = path.resolve(options.rootDir);
		this.maxArtifactBytes = maxBytes;
		this.now = options.now ?? (() => new Date().toISOString());
	}

	async collectAttemptOutputs(input: {
		attemptId: string;
		nodeKey: string;
		declaredOutputs: Readonly<Record<string, ArtifactKind>>;
		artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
		defaultMaxBytes: number;
		attemptDir: string;
		outputPaths: Readonly<Record<string, string>>;
	}): Promise<{ ok: true; handles: Record<string, ArtifactHandle>; verdicts: Record<string, VerdictRef> } | ArtifactValidationError> {
		if (!isSafeSegment(input.attemptId)) {
			return fail("invalid_handle", `invalid attemptId '${String(input.attemptId)}'`);
		}
		if (typeof input.nodeKey !== "string" || input.nodeKey.length === 0 || CONTROL_CHAR_PATTERN.test(input.nodeKey)) {
			return fail("invalid_handle", "nodeKey must be a non-empty string without control characters");
		}
		if (typeof input.attemptDir !== "string" || input.attemptDir.length === 0 || input.attemptDir.includes("\0")) {
			return fail("path_escape", "attemptDir must be a non-empty path without NUL bytes");
		}
		if (!isPlainRecord(input.declaredOutputs) || !isPlainRecord(input.outputPaths)) {
			return fail("invalid_handle", "declaredOutputs and outputPaths must be plain objects");
		}
		if (!isPositiveBoundedInt(input.defaultMaxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
			return fail("size_exceeded", `defaultMaxBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`);
		}

		const overlapErr = checkNoRootOverlap(this.rootDir, input.attemptDir, "attemptDir");
		if (overlapErr) return overlapErr;

		const attemptBase = checkBaseDir(input.attemptDir, false);
		if (!attemptBase.ok) return attemptBase;

		// 1. Validate declared vs provided ports and kinds before touching any file.
		const declaredPorts = Object.keys(input.declaredOutputs);
		for (const port of declaredPorts) {
			if (!isSafePortName(port)) return fail("invalid_handle", `invalid declared output port '${port}'`, port);
			const kind = input.declaredOutputs[port];
			if (!isValidArtifactKind(kind)) return fail("bad_kind", `invalid declared artifact kind '${String(kind)}'`, port);
			if (!hasOwn(input.outputPaths, port)) {
				return fail("missing_output", `declared output port '${port}' is missing from outputPaths`, port);
			}
		}
		for (const port of Object.keys(input.outputPaths)) {
			if (!hasOwn(input.declaredOutputs, port)) {
				return fail("extra_output", `undeclared output port '${port}' returned`, port);
			}
		}

		// Short-circuit empty output set (still confirms no extra outputs).
		if (declaredPorts.length === 0) {
			return { ok: true, handles: {}, verdicts: {} };
		}

		// Validate all output paths and type bounds before creating any staging directory.
		const specs: Array<{ port: string; kind: ArtifactKind; segments: string[]; maxBytes: number; format?: ArtifactFormat }> = [];
		for (const port of declaredPorts) {
			const kind = input.declaredOutputs[port]!;
			const relPath = input.outputPaths[port];
			const split = splitConfinedPath(relPath, port);
			if (!split.ok) return split;
			const resolved = resolveTypeSpec(kind, input.artifactTypes, input.defaultMaxBytes, this.maxArtifactBytes, port);
			if (!resolved.ok) return resolved;
			specs.push({ port, kind, segments: split.segments, maxBytes: resolved.maxBytes, format: resolved.format });
		}

		// 2. Ensure confined store directories exist (refuses symlinks).
		const tmpParentRes = ensureConfinedDir(this.rootDir, [this.flowId, TEMP_DIR]);
		if (!tmpParentRes.ok) return tmpParentRes;
		const pubParentRes = ensureConfinedDir(this.rootDir, [this.flowId, PUBLISHED_DIR]);
		if (!pubParentRes.ok) return pubParentRes;

		const publishDir = `${input.attemptId.slice(0, MAX_ATTEMPT_PREFIX_LENGTH)}-${randomUUID()}`;
		const tmpDir = path.join(tmpParentRes.dirPath, publishDir);
		const tmpPayloadDir = path.join(tmpDir, PAYLOAD_DIR);
		const finalDir = path.join(pubParentRes.dirPath, publishDir);

		let createdTmp = false;
		let tmpStat: fs.Stats | undefined;
		try {
			fs.mkdirSync(tmpDir, { mode: 0o700 });
			createdTmp = true;
			tmpStat = fs.lstatSync(tmpDir);
			fs.mkdirSync(tmpPayloadDir, { mode: 0o700 });

			const prepared: PreparedOutput[] = [];
			for (const spec of specs) {
				const opened = openConfinedRegularFile(input.attemptDir, spec.segments, "missing_output", spec.port);
				if (!opened.ok) return opened;
				const needBytes = spec.kind === "VerdictRef" || (spec.format !== undefined && spec.format !== "binary");
				let staged: ReturnType<typeof copyBoundedFdToNewFile>;
				try {
					staged = copyBoundedFdToNewFile(
						opened.fd,
						opened.size,
						spec.maxBytes,
						path.join(tmpPayloadDir, spec.port),
						needBytes,
						spec.port,
					);
				} finally {
					fs.closeSync(opened.fd);
				}
				if (!staged.ok) return staged;

				let verdict: VerdictRef | undefined;
				let summary: string | undefined;
				if (spec.kind === "VerdictRef") {
					const vRes = parseAndValidateVerdict(staged.bytes!, spec.port);
					if (!vRes.ok) return vRes;
					verdict = vRes.verdict;
					if (verdict.summary.length > 0) summary = verdict.summary;
				} else if (spec.format !== undefined && spec.format !== "binary") {
					const fmtErr = validateArtifactFormat(staged.bytes!, spec.format, spec.port);
					if (fmtErr) return fmtErr;
				}

				const relPath = path.posix.join(this.flowId, PUBLISHED_DIR, publishDir, PAYLOAD_DIR, spec.port);
				const id = `${input.nodeKey}.${spec.port}`.slice(0, MAX_ID_LENGTH);
				prepared.push({
					port: spec.port,
					kind: spec.kind,
					id,
					relPath,
					sha256: staged.sha256,
					bytes: staged.total,
					summary,
					verdict,
				});
			}

			// 3. Write manifest and atomically publish the entire output set with a single renameSync.
			const manifestArtifacts: Record<string, ManifestArtifactEntry> = {};
			for (const item of prepared) {
				setOwn(manifestArtifacts, item.port, {
					kind: item.kind,
					id: item.id,
					path: item.relPath,
					sha256: item.sha256,
					bytes: item.bytes,
					...(item.summary !== undefined ? { summary: item.summary } : {}),
				});
			}
			const manifest: PublishedManifest = {
				v: 1,
				flowId: this.flowId,
				attemptId: input.attemptId,
				nodeKey: input.nodeKey,
				publishedAt: this.now(),
				artifacts: manifestArtifacts,
			};
			const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`, "utf8");
			if (manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
				return fail("size_exceeded", `manifest size ${manifestBytes.byteLength} exceeds limit ${MAX_MANIFEST_BYTES}`);
			}
			writeNewFileSync(path.join(tmpDir, MANIFEST_FILE), manifestBytes);
			fsyncDirBestEffort(tmpPayloadDir);
			fsyncDirBestEffort(tmpDir);

			fs.renameSync(tmpDir, finalDir);
			createdTmp = false;
			tmpStat = undefined;
			fsyncDirBestEffort(pubParentRes.dirPath);

			const handles: Record<string, ArtifactHandle> = {};
			const verdicts: Record<string, VerdictRef> = {};
			for (const item of prepared) {
				const handle: ArtifactHandle = {
					kind: item.kind,
					id: item.id,
					path: item.relPath,
					sha256: item.sha256,
					bytes: item.bytes,
					...(item.summary !== undefined ? { summary: item.summary } : {}),
				};
				setOwn(handles, item.port, handle);
				if (item.verdict !== undefined) setOwn(verdicts, item.port, item.verdict);
			}
			return { ok: true, handles, verdicts };
		} catch (error) {
			return fail("io_error", `failed to publish attempt outputs: ${errorMessage(error)}`);
		} finally {
			if (createdTmp) {
				removeOwnCreatedTempDir(tmpDir, tmpStat);
			}
		}
	}

	/**
	 * Additive helper to publish a single flow-scoped artifact (such as an initial workflow input)
	 * through the same validation, hashing, manifest, and atomic publish pipeline.
	 */
	async publishArtifact(
		input: PublishArtifactInput,
	): Promise<{ ok: true; handle: ArtifactHandle; verdict?: VerdictRef } | ArtifactValidationError> {
		if (!isSafePortName(input.port)) {
			return fail("invalid_handle", `invalid artifact port '${String(input.port)}'`, input.port);
		}
		if (!isValidArtifactKind(input.kind)) {
			return fail("bad_kind", `invalid artifact kind '${String(input.kind)}'`, input.port);
		}
		if (typeof input.id !== "string" || input.id.length === 0 || input.id.length > MAX_ID_LENGTH || input.id.includes("\0")) {
			return fail("invalid_handle", "artifact id must be a non-empty bounded string", input.port);
		}
		const defaultMax = input.defaultMaxBytes ?? this.maxArtifactBytes;
		const resolved = resolveTypeSpec(input.kind, input.artifactTypes, defaultMax, this.maxArtifactBytes, input.port);
		if (!resolved.ok) return resolved;

		let bytes: Uint8Array;
		if (input.data instanceof Uint8Array) {
			bytes = input.data;
		} else if (typeof input.data === "string") {
			bytes = Buffer.from(input.data, "utf8");
		} else if (input.kind === "VerdictRef") {
			if (!isVerdictRef(input.data)) {
				return fail("invalid_verdict", "VerdictRef data failed schema validation", input.port);
			}
			try {
				bytes = Buffer.from(canonicalJson(input.data), "utf8");
			} catch {
				return fail("invalid_verdict", "VerdictRef data is not canonically serializable", input.port);
			}
		} else {
			return fail("invalid_handle", "artifact data must be Uint8Array, string, or VerdictRef (for kind 'VerdictRef')", input.port);
		}

		if (bytes.byteLength > resolved.maxBytes) {
			return fail("size_exceeded", `artifact size ${bytes.byteLength} exceeds limit ${resolved.maxBytes}`, input.port);
		}

		if (input.summary !== undefined && typeof input.summary !== "string") {
			return fail("invalid_handle", "artifact summary must be a string", input.port);
		}
		let verdict: VerdictRef | undefined;
		let summary = input.summary;
		if (input.kind === "VerdictRef") {
			const vRes = parseAndValidateVerdict(bytes, input.port);
			if (!vRes.ok) return vRes;
			verdict = vRes.verdict;
			if (input.summary !== undefined && input.summary !== verdict.summary) {
				return fail("invalid_verdict", "VerdictRef summary must match payload summary", input.port);
			}
			summary = verdict.summary.length > 0 ? verdict.summary : undefined;
		} else if (resolved.format !== undefined && resolved.format !== "binary") {
			const fmtErr = validateArtifactFormat(bytes, resolved.format, input.port);
			if (fmtErr) return fmtErr;
		}

		const attemptId = input.attemptId ?? "seed";
		if (!isSafeSegment(attemptId)) {
			return fail("invalid_handle", `invalid attemptId '${String(attemptId)}'`, input.port);
		}
		const nodeKey = input.nodeKey ?? "$in";
		if (typeof nodeKey !== "string" || nodeKey.length === 0 || CONTROL_CHAR_PATTERN.test(nodeKey)) {
			return fail("invalid_handle", "nodeKey must be a non-empty string without control characters", input.port);
		}

		const tmpParentRes = ensureConfinedDir(this.rootDir, [this.flowId, TEMP_DIR], input.port);
		if (!tmpParentRes.ok) return tmpParentRes;
		const pubParentRes = ensureConfinedDir(this.rootDir, [this.flowId, PUBLISHED_DIR], input.port);
		if (!pubParentRes.ok) return pubParentRes;

		const publishDir = `${attemptId.slice(0, MAX_ATTEMPT_PREFIX_LENGTH)}-${randomUUID()}`;
		const tmpDir = path.join(tmpParentRes.dirPath, publishDir);
		const tmpPayloadDir = path.join(tmpDir, PAYLOAD_DIR);
		const finalDir = path.join(pubParentRes.dirPath, publishDir);
		const relPath = path.posix.join(this.flowId, PUBLISHED_DIR, publishDir, PAYLOAD_DIR, input.port);
		const sha256 = createHash("sha256").update(bytes).digest("hex");

		let createdTmp = false;
		let tmpStat: fs.Stats | undefined;
		try {
			fs.mkdirSync(tmpDir, { mode: 0o700 });
			createdTmp = true;
			tmpStat = fs.lstatSync(tmpDir);
			fs.mkdirSync(tmpPayloadDir, { mode: 0o700 });
			writeNewFileSync(path.join(tmpPayloadDir, input.port), bytes);

			const artifacts: Record<string, ManifestArtifactEntry> = {};
			setOwn(artifacts, input.port, {
				kind: input.kind,
				id: input.id,
				path: relPath,
				sha256,
				bytes: bytes.byteLength,
				...(summary !== undefined ? { summary } : {}),
			});
			const manifest: PublishedManifest = {
				v: 1,
				flowId: this.flowId,
				attemptId,
				nodeKey,
				publishedAt: this.now(),
				artifacts,
			};
			const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`, "utf8");
			if (manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
				return fail("size_exceeded", `manifest size ${manifestBytes.byteLength} exceeds limit ${MAX_MANIFEST_BYTES}`, input.port);
			}
			writeNewFileSync(path.join(tmpDir, MANIFEST_FILE), manifestBytes);
			fsyncDirBestEffort(tmpPayloadDir);
			fsyncDirBestEffort(tmpDir);

			fs.renameSync(tmpDir, finalDir);
			createdTmp = false;
			tmpStat = undefined;
			fsyncDirBestEffort(pubParentRes.dirPath);

			const handle: ArtifactHandle = {
				kind: input.kind,
				id: input.id,
				path: relPath,
				sha256,
				bytes: bytes.byteLength,
				...(summary !== undefined ? { summary } : {}),
			};
			return verdict !== undefined ? { ok: true, handle, verdict } : { ok: true, handle };
		} catch (error) {
			return fail("io_error", `failed to publish artifact: ${errorMessage(error)}`, input.port);
		} finally {
			if (createdTmp) {
				removeOwnCreatedTempDir(tmpDir, tmpStat);
			}
		}
	}

	verifyHandle(
		handle: ArtifactHandle,
		expectedKind: ArtifactKind,
		opts?: { maxBytes?: number; expectedFlowId?: string },
	): { ok: true; bytes: number; verdict?: VerdictRef } | ArtifactValidationError {
		const res = this.verifyInternal(handle, expectedKind, opts, false);
		if (!res.ok) return res;
		return res.verdict !== undefined ? { ok: true, bytes: res.total, verdict: res.verdict } : { ok: true, bytes: res.total };
	}

	async readVerifiedBytes(
		handle: ArtifactHandle,
		expectedKind: ArtifactKind,
		opts?: { maxBytes?: number; expectedFlowId?: string },
	): Promise<{ ok: true; bytes: Uint8Array; verdict?: VerdictRef } | ArtifactValidationError> {
		const res = this.verifyInternal(handle, expectedKind, opts, true);
		if (!res.ok) return res;
		return res.verdict !== undefined
			? { ok: true, bytes: res.bytes!, verdict: res.verdict }
			: { ok: true, bytes: res.bytes! };
	}

	async stageAttemptInputs(input: {
		attemptDir: string;
		inputs: Readonly<Record<string, ArtifactHandle>>;
		declaredInputs: Readonly<Record<string, ArtifactKind>>;
		artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
		defaultMaxBytes: number;
	}): Promise<{ ok: true; stagedPaths: Record<string, string> } | ArtifactValidationError> {
		if (typeof input.attemptDir !== "string" || input.attemptDir.length === 0 || input.attemptDir.includes("\0")) {
			return fail("path_escape", "attemptDir must be a non-empty path without NUL bytes");
		}
		if (!isPlainRecord(input.declaredInputs) || !isPlainRecord(input.inputs)) {
			return fail("invalid_handle", "declaredInputs and inputs must be plain objects");
		}
		if (!isPositiveBoundedInt(input.defaultMaxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
			return fail("size_exceeded", `defaultMaxBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`);
		}

		// Reject overlapping staging dir before creating or touching attemptDir.
		const overlapErr = checkNoRootOverlap(this.rootDir, input.attemptDir, "attemptDir");
		if (overlapErr) return overlapErr;

		// Refuse symlinked or non-directory attemptDir before reading or creating anything.
		const attemptBase = checkBaseDir(input.attemptDir, true);
		if (!attemptBase.ok) return attemptBase;

		const declaredPorts = Object.keys(input.declaredInputs);
		for (const port of declaredPorts) {
			if (!isSafePortName(port)) return fail("invalid_handle", `invalid declared input port '${port}'`, port);
			const kind = input.declaredInputs[port];
			if (!isValidArtifactKind(kind)) return fail("bad_kind", `invalid declared input kind '${String(kind)}'`, port);
			if (!hasOwn(input.inputs, port) || input.inputs[port] === undefined) {
				return fail("invalid_handle", `missing declared input port '${port}'`, port);
			}
		}
		for (const port of Object.keys(input.inputs)) {
			if (!hasOwn(input.declaredInputs, port)) {
				return fail("extra_output", `undeclared input port '${port}' supplied`, port);
			}
		}

		if (declaredPorts.length === 0) {
			return { ok: true, stagedPaths: {} };
		}

		const inputsDir = path.join(input.attemptDir, INPUTS_DIR);
		const existingInputs = fs.lstatSync(inputsDir, { throwIfNoEntry: false });
		if (existingInputs) {
			if (existingInputs.isSymbolicLink()) return fail("symlink", `attempt inputs path must not be a symlink: '${INPUTS_DIR}'`);
			if (!existingInputs.isDirectory()) return fail("not_regular_file", `attempt inputs path is not a directory: '${INPUTS_DIR}'`);
			if (fs.readdirSync(inputsDir).length > 0) {
				return fail("io_error", "attempt inputs directory is already populated");
			}
		}

		// Verify and read EVERY input before writing anything to attemptDir/inputs.
		const stagedEntries: StagedInputEntry[] = [];
		for (const port of declaredPorts) {
			const kind = input.declaredInputs[port]!;
			const resolved = resolveTypeSpec(kind, input.artifactTypes, input.defaultMaxBytes, this.maxArtifactBytes, port);
			if (!resolved.ok) return resolved;

			const verified = this.verifyInternal(input.inputs[port]!, kind, {
				maxBytes: resolved.maxBytes,
				expectedFlowId: this.flowId,
			}, true);
			if (!verified.ok) return fail(verified.code, verified.message, port);

			if (kind !== "VerdictRef" && resolved.format !== undefined && resolved.format !== "binary") {
				const fmtErr = validateArtifactFormat(verified.bytes!, resolved.format, port);
				if (fmtErr) return fmtErr;
			}
			stagedEntries.push({
				port,
				fileName: stagedFileName(port, kind, resolved.format),
				bytes: verified.bytes!,
			});
		}

		const tmpInputsDir = path.join(input.attemptDir, `.inputs-tmp-${randomUUID()}`);
		let createdTmp = false;
		let tmpStat: fs.Stats | undefined;
		try {
			fs.mkdirSync(tmpInputsDir, { mode: 0o700 });
			createdTmp = true;
			tmpStat = fs.lstatSync(tmpInputsDir);
			for (const entry of stagedEntries) {
				writeNewFileSync(path.join(tmpInputsDir, entry.fileName), entry.bytes);
			}
			fsyncDirBestEffort(tmpInputsDir);

			const recheck = fs.lstatSync(inputsDir, { throwIfNoEntry: false });
			if (recheck) {
				if (recheck.isSymbolicLink()) return fail("symlink", `attempt inputs path must not be a symlink: '${INPUTS_DIR}'`);
				if (!recheck.isDirectory()) return fail("not_regular_file", `attempt inputs path is not a directory: '${INPUTS_DIR}'`);
				if (fs.readdirSync(inputsDir).length > 0) {
					return fail("io_error", "attempt inputs directory is already populated");
				}
				fs.rmdirSync(inputsDir);
			}
			fs.renameSync(tmpInputsDir, inputsDir);
			createdTmp = false;
			tmpStat = undefined;
			fsyncDirBestEffort(input.attemptDir);

			const stagedPaths: Record<string, string> = {};
			for (const entry of stagedEntries) {
				setOwn(stagedPaths, entry.port, path.join(inputsDir, entry.fileName));
			}
			return { ok: true, stagedPaths };
		} catch (error) {
			return fail("io_error", `failed to stage attempt inputs: ${errorMessage(error)}`);
		} finally {
			if (createdTmp) {
				removeOwnCreatedTempDir(tmpInputsDir, tmpStat);
			}
		}
	}

	private verifyInternal(
		handle: unknown,
		expectedKind: ArtifactKind,
		opts: { maxBytes?: number; expectedFlowId?: string } | undefined,
		returnBytes: boolean,
	): { ok: true; total: number; bytes?: Uint8Array; verdict?: VerdictRef } | ArtifactValidationError {
		if (!isValidArtifactKind(expectedKind)) {
			return fail("bad_kind", `invalid expected artifact kind '${String(expectedKind)}'`);
		}
		if (opts?.expectedFlowId !== undefined && opts.expectedFlowId !== this.flowId) {
			return fail("cross_run", `expected flowId '${opts.expectedFlowId}' does not match store flowId '${this.flowId}'`);
		}
		let effectiveMaxBytes = this.maxArtifactBytes;
		if (opts?.maxBytes !== undefined) {
			if (!isPositiveBoundedInt(opts.maxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
				return fail("size_exceeded", `maxBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`);
			}
			effectiveMaxBytes = Math.min(opts.maxBytes, this.maxArtifactBytes);
		}

		const shaped = validateHandleShape(handle, expectedKind, effectiveMaxBytes);
		if (!shaped.ok) return shaped;
		const validHandle = shaped.handle;
		const segments = shaped.segments;

		// Reject any cross-flow path before touching the filesystem so no existence or type oracle exists.
		if (segments[0] !== this.flowId) {
			return fail("cross_run", `artifact handle path does not belong to flow '${this.flowId}'`);
		}
		// Never allow verifying or reusing transient crash-leftover `.tmp` paths.
		if (segments[1] === TEMP_DIR) {
			return fail("invalid_handle", "artifact handle path must not reference transient '.tmp' storage");
		}
		const parsedPath = parseStorePath(segments);

		// Open payload with confined no-follow non-blocking regular-file checks.
		const openedPayload = openConfinedRegularFile(this.rootDir, segments, "missing_output");
		if (!openedPayload.ok) {
			return openedPayload;
		}

		try {
			if (!parsedPath) {
				return fail("invalid_handle", "artifact handle path is not a published store entry");
			}

			// Read and validate the immutable manifest for this published output set.
			const manifestSegments = [this.flowId, PUBLISHED_DIR, parsedPath.publishDir, MANIFEST_FILE];
			const openedManifest = openConfinedRegularFile(this.rootDir, manifestSegments, "invalid_handle");
			if (!openedManifest.ok) {
				return fail(
					openedManifest.code,
					openedManifest.code === "invalid_handle"
						? "artifact manifest missing; handle was not published by this store"
						: openedManifest.message,
				);
			}
			let manifestRead: ReturnType<typeof readBoundedFd>;
			try {
				manifestRead = readBoundedFd(openedManifest.fd, openedManifest.size, MAX_MANIFEST_BYTES, true);
			} finally {
				fs.closeSync(openedManifest.fd);
			}
			if (!manifestRead.ok) return manifestRead;
			const parsedManifest = parseManifest(manifestRead.bytes!);
			if (!parsedManifest.ok) return parsedManifest;
			const manifest = parsedManifest.manifest;

			if (manifest.flowId !== this.flowId) {
				return fail("cross_run", `artifact manifest belongs to flow '${manifest.flowId}', not '${this.flowId}'`);
			}
			if (!hasOwn(manifest.artifacts, parsedPath.port)) {
				return fail("invalid_handle", `artifact port '${parsedPath.port}' is not recorded in manifest`);
			}
			const entry = manifest.artifacts[parsedPath.port];
			if (!validateManifestEntry(entry)) {
				return fail("invalid_handle", `manifest entry for port '${parsedPath.port}' is malformed`);
			}
			if (entry.kind !== validHandle.kind || entry.kind !== expectedKind) {
				return fail("bad_kind", `artifact manifest kind '${entry.kind}' does not match '${expectedKind}'`);
			}
			if (entry.path !== validHandle.path) {
				return fail("invalid_handle", "artifact handle path does not match manifest entry");
			}
			if (entry.id !== validHandle.id) {
				return fail("invalid_handle", "artifact handle id does not match manifest entry");
			}
			if (entry.sha256 !== validHandle.sha256) {
				return fail("hash_mismatch", "artifact handle sha256 does not match manifest entry");
			}
			if (entry.bytes > effectiveMaxBytes) {
				return fail("size_exceeded", `manifest artifact size ${entry.bytes} exceeds limit ${effectiveMaxBytes}`);
			}
			if (validHandle.bytes !== undefined && validHandle.bytes !== entry.bytes) {
				return fail("invalid_handle", "artifact handle bytes does not match manifest entry");
			}
			const handleSummary = hasOwn(validHandle, "summary") ? validHandle.summary : undefined;
			const entrySummary = hasOwn(entry, "summary") ? entry.summary : undefined;
			if (handleSummary !== entrySummary) {
				return fail("invalid_handle", "artifact handle summary does not match manifest entry");
			}

			// Read and hash actual payload bytes within strict bounds.
			const collectBytes = returnBytes || expectedKind === "VerdictRef";
			const read = readBoundedFd(openedPayload.fd, openedPayload.size, effectiveMaxBytes, collectBytes);
			if (!read.ok) return read;
			if (read.total !== entry.bytes) {
				return fail("hash_mismatch", `artifact payload size ${read.total} does not match expected ${entry.bytes}`);
			}
			if (read.sha256 !== entry.sha256 || read.sha256 !== validHandle.sha256) {
				return fail("hash_mismatch", "artifact payload SHA-256 does not match expected digest");
			}

			let verdict: VerdictRef | undefined;
			if (expectedKind === "VerdictRef") {
				const vRes = parseAndValidateVerdict(read.bytes!);
				if (!vRes.ok) return vRes;
				verdict = vRes.verdict;
				const derivedSummary = verdict.summary.length > 0 ? verdict.summary : undefined;
				if (entrySummary !== undefined && entrySummary !== verdict.summary) {
					return fail("invalid_verdict", "artifact manifest summary does not match VerdictRef payload");
				}
				if (handleSummary !== derivedSummary) {
					return fail("invalid_verdict", "artifact handle summary does not match VerdictRef payload");
				}
			}
			return { ok: true, total: read.total, bytes: returnBytes ? read.bytes : undefined, verdict };
		} finally {
			fs.closeSync(openedPayload.fd);
		}
	}
}

/** Factory for `FileArtifactStore`. */
export function createFileArtifactStore(options: FileArtifactStoreOptions): FileArtifactStore {
	return new FileArtifactStore(options);
}

export interface ReadBoundedExternalFileOptions {
	/** Operator-supplied local file path (absolute or relative without '..' traversal). */
	filePath: string;
	/** Maximum allowed regular file size in bytes (bounded by MAX_ARTIFACT_BYTES_LIMIT). */
	maxBytes: number;
	/** Optional port label for diagnostics; raw file path and contents are omitted from messages. */
	port?: string;
	/** Optional forbidden absolute roots (e.g. stateDir, receiptsDir, policyPath, git metadata). */
	forbiddenRoots?: readonly string[];
	/** Base directory for relative paths (defaults to process.cwd()). */
	cwd?: string;
}

/**
 * Safely reads a bounded regular external file (for operator `--input port=file` ingestion).
 * Rejects traversal (`..`), control chars, backslashes, symlinks in any walked directory
 * component or leaf, FIFOs/sockets/devices/directories (using `O_NONBLOCK` to avoid FIFO hangs),
 * hardlinks (`nlink !== 1`), `.git` segments, forbidden roots, and oversized files.
 */
export function readBoundedExternalFile(
	options: ReadBoundedExternalFileOptions,
): { ok: true; bytes: Uint8Array; total: number; sha256: string } | ArtifactValidationError {
	const port = options.port;
	const unsupported = checkConfinementPlatformSupport(port);
	if (unsupported) return unsupported;

	if (!isPositiveBoundedInt(options.maxBytes, MAX_ARTIFACT_BYTES_LIMIT)) {
		return fail("size_exceeded", `maxBytes must be an integer in [1, ${MAX_ARTIFACT_BYTES_LIMIT}]`, port);
	}
	const raw = options.filePath;
	if (typeof raw !== "string" || raw.length === 0) {
		return fail("path_escape", "input file path must be a non-empty string", port);
	}
	if (CONTROL_CHAR_PATTERN.test(raw)) {
		return fail("path_escape", "input file path must not contain control characters", port);
	}
	if (raw.includes("\\")) {
		return fail("path_escape", "input file path must use POSIX '/' separators only", port);
	}
	if (raw.endsWith("/") || WINDOWS_DRIVE_PATTERN.test(raw)) {
		return fail("path_escape", "input file path must refer to a regular file", port);
	}

	const isAbs = path.isAbsolute(raw);
	const rawSegments = (isAbs ? raw.slice(1) : raw).split("/");
	const walkSegments: string[] = [];
	for (const seg of rawSegments) {
		if (seg === ".") continue;
		if (seg.length === 0) {
			return fail("path_escape", "input file path must not contain empty segments", port);
		}
		if (seg === "..") {
			return fail("path_escape", "input file path must not contain '..' traversal segments", port);
		}
		if (seg.toLowerCase() === ".git") {
			return fail("path_escape", "input file path must not reference '.git'", port);
		}
		walkSegments.push(seg);
	}
	if (walkSegments.length === 0) {
		return fail("not_regular_file", "input file path must refer to a regular file", port);
	}

	let startDir: string;
	if (isAbs) {
		startDir = "/";
	} else {
		const cwdBase = path.resolve(options.cwd ?? process.cwd());
		const cwdCheck = checkBaseDir(cwdBase, false);
		if (!cwdCheck.ok) return fail(cwdCheck.code === "missing_output" ? "missing_output" : cwdCheck.code, "base working directory unavailable for relative input path", port);
		startDir = cwdCheck.realDir;
	}

	let current = startDir;
	let expectedReal = startDir;
	for (let i = 0; i < walkSegments.length - 1; i++) {
		const seg = walkSegments[i]!;
		current = path.join(current, seg);
		expectedReal = path.join(expectedReal, seg);
		let st: fs.Stats | undefined;
		try {
			st = fs.lstatSync(current, { throwIfNoEntry: false });
		} catch (error) {
			return fail("io_error", `failed to inspect input path component: ${errorMessage(error)}`, port);
		}
		if (!st) return fail("missing_output", "input file does not exist", port);
		if (st.isSymbolicLink()) return fail("symlink", "input file path contains a symlinked directory", port);
		if (!st.isDirectory()) return fail("not_regular_file", "input file path component is not a directory", port);
		const dirFdRes = openConfinedDirFd(current, st.dev, st.ino, expectedReal, "missing_output", "input directory", port);
		if (!dirFdRes.ok) return dirFdRes;
		fs.closeSync(dirFdRes.fd);
	}

	const leaf = walkSegments[walkSegments.length - 1]!;
	const filePath = path.join(current, leaf);
	const expectedFileReal = path.join(expectedReal, leaf);
	let lst: fs.Stats | undefined;
	try {
		lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
	} catch (error) {
		return fail("io_error", `failed to inspect input file: ${errorMessage(error)}`, port);
	}
	if (!lst) return fail("missing_output", "input file does not exist", port);
	if (lst.isSymbolicLink()) return fail("symlink", "input file must not be a symlink", port);
	if (!lst.isFile()) return fail("not_regular_file", "input file must be a regular file", port);

	let fd: number;
	try {
		fd = fs.openSync(filePath, OPEN_READ_FLAGS);
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ELOOP") return fail("symlink", "input file must not be a symlink", port);
		if (code === "ENOENT") return fail("missing_output", "input file does not exist", port);
		if (code === "EISDIR" || code === "ENXIO") return fail("not_regular_file", "input file must be a regular file", port);
		return fail("io_error", `failed to open input file: ${errorMessage(error)}`, port);
	}

	try {
		const fst = fs.fstatSync(fd);
		if (!fst.isFile()) {
			return fail("not_regular_file", "input file must be a regular file", port);
		}
		if (fst.dev !== lst.dev || fst.ino !== lst.ino) {
			return fail("not_regular_file", "input file changed while opening", port);
		}
		if (fst.nlink !== 1) {
			return fail("not_regular_file", `hard-linked input file rejected (nlink=${fst.nlink})`, port);
		}
		const fdPathRes = readFdPath(fd, port);
		if (!fdPathRes.ok) return fdPathRes;
		if (fdPathRes.fdPath !== expectedFileReal) {
			return fail("path_escape", "opened input file descriptor resolved to an unexpected path", port);
		}
		if (fdPathRes.fdPath.split("/").some((seg) => seg.toLowerCase() === ".git")) {
			return fail("path_escape", "input file must not reside inside '.git'", port);
		}
		if (options.forbiddenRoots && options.forbiddenRoots.length > 0) {
			for (const root of options.forbiddenRoots) {
				const canonRoot = resolveCanonicalPath(root);
				const rootTarget = canonRoot.ok ? canonRoot.canonical : path.resolve(root);
				if (pathsOverlap(fdPathRes.fdPath, rootTarget) || pathsOverlap(fdPathRes.fdPath, path.resolve(root))) {
					return fail("path_escape", "input file must not reside inside a private or forbidden directory", port);
				}
			}
		}
		const read = readBoundedFd(fd, fst.size, options.maxBytes, true, port);
		if (!read.ok) return read;
		return { ok: true, bytes: read.bytes!, total: read.total, sha256: read.sha256 };
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Validates raw artifact bytes against declared kind, size limit, optional format
 * (`json` / `text` / `binary`), and strict `VerdictRef` schema without touching disk.
 */
export function validateArtifactPayload(input: {
	bytes: Uint8Array;
	kind: ArtifactKind;
	artifactTypes?: Readonly<Record<string, ArtifactTypeSpec>>;
	defaultMaxBytes: number;
	port?: string;
}): { ok: true; verdict?: VerdictRef } | ArtifactValidationError {
	if (!isValidArtifactKind(input.kind)) {
		return fail("bad_kind", `invalid artifact kind '${String(input.kind)}'`, input.port);
	}
	const resolved = resolveTypeSpec(input.kind, input.artifactTypes, input.defaultMaxBytes, MAX_ARTIFACT_BYTES_LIMIT, input.port);
	if (!resolved.ok) return resolved;
	if (input.bytes.byteLength > resolved.maxBytes) {
		return fail("size_exceeded", `artifact size ${input.bytes.byteLength} exceeds limit ${resolved.maxBytes}`, input.port);
	}
	if (input.kind === "VerdictRef") {
		const vRes = parseAndValidateVerdict(input.bytes, input.port);
		if (!vRes.ok) return vRes;
		return { ok: true, verdict: vRes.verdict };
	}
	if (resolved.format !== undefined && resolved.format !== "binary") {
		const fmtErr = validateArtifactFormat(input.bytes, resolved.format, input.port);
		if (fmtErr) return fmtErr;
	}
	return { ok: true };
}
