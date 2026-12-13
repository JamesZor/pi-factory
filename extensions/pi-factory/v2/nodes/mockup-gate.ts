/**
 * pi-factory V2 — Read-only loopback HTML comparator (`mockup_gate` node & `/factory mockup`).
 *
 * Security invariants (Council Clash 3):
 *  - Loopback-only (`127.0.0.1` / `localhost` / `::1`) with a random 128-bit token route and strict
 *    `Host` DNS-rebinding validation (`isAllowedShowMeHost`).
 *  - Strictly read-only HTTP (`GET` / `HEAD` only; `405` on `POST` and all mutating methods).
 *  - Zero browser POST write API: decisions are only settled when the human runs `/factory mockup lock`
 *    in Pi, binding the validated `KEY:value` design tokens to `sha256(html)`.
 *  - Strict repo path confinement for HTML artifacts (no `..`, no absolute escapes, no symlink escapes,
 *    `.html` files only).
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hasTerminalControls, sanitizeLine } from "../../sanitize.ts";
import { isAllowedShowMeHost, type ShowMeServer, type ShowMeServerOptions } from "../../ui/html-server.ts";
import type { FlowManager } from "../flow/index.ts";
import type { GraphExecutionContext, NodeHandler, NodeStepOutcome } from "../graph/index.ts";
import { FileLeaseManager, resolveGitCommonLocksDir } from "../locks.ts";
import { renderDecisionsMarkdown, renderFindingsMarkdown, renderStateMarkdown } from "../memory/index.ts";
import { openPresetStore, readProjectConfig } from "../presets/index.ts";
import {
	canonicalJson,
	sha256Hex,
	type ArtifactHandle,
	type DecisionRecord,
	type NodeSpec,
	type ProjectSnapshot,
} from "../types.ts";

const SPEC_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/;
const SPEC_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_MOCKUP_BYTES = 10 * 1024 * 1024;
const ALLOWED_LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

const MOCKUP_SECURITY_HEADERS: Readonly<Record<string, string>> = {
	"Content-Security-Policy":
		"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "no-store",
};

export interface MockupSpecToken {
	key: string;
	value: string;
}

export type ParseMockupSpecResult =
	| { ok: true; normalized: string; tokens: Array<{ key: string; value: string }> }
	| { ok: false; message: string };

export interface LoopbackHtmlServerOptions extends ShowMeServerOptions {
	html: string;
	title?: string;
	onClose?: () => void;
}

export interface ActiveMockupSession {
	readonly repoRoot: string;
	readonly server: ShowMeServer;
	readonly htmlRelPath: string;
	readonly artifactSha256: string;
	readonly title: string;
	readonly startedAt: string;
}

export interface LockMockupDecisionOptions {
	specTokens: string;
	artifactSha256?: string;
	title?: string;
	userWords?: string;
	ticketKey?: string;
	flowId?: string;
}

interface ConfinedHtmlArtifact {
	absPath: string;
	relPath: string;
	html: string;
	artifactSha256: string;
}

type ConfineResult =
	| { ok: true; artifact: ConfinedHtmlArtifact }
	| { ok: false; code: "not_found" | "unsafe_path" | "invalid_file"; message: string };

const activeSessions = new Map<string, ActiveMockupSession>();

/**
 * Parse and normalize pipe-separated `KEY:value` design tokens (e.g. `"V1:box-swimlanes | V2:split-accordion"`).
 * Rejects empty input, malformed segments, invalid keys/values, and duplicate keys.
 */
export function parseMockupSpecTokens(raw: string): ParseMockupSpecResult {
	if (typeof raw !== "string") {
		return { ok: false, message: "Spec tokens must be a string." };
	}
	const trimmed = raw.trim();
	if (!trimmed) {
		return { ok: false, message: "Spec tokens must not be empty. Expected format: KEY:value | KEY2:value2" };
	}

	const parts = trimmed.split("|");
	const tokens: Array<{ key: string; value: string }> = [];
	const seenKeys = new Set<string>();

	for (let i = 0; i < parts.length; i++) {
		const segment = parts[i].trim();
		if (!segment) {
			return { ok: false, message: `Empty token segment at position ${i + 1}.` };
		}
		const colonIndex = segment.indexOf(":");
		if (colonIndex <= 0 || colonIndex === segment.length - 1) {
			return { ok: false, message: `Malformed token ${JSON.stringify(segment)}; expected KEY:value.` };
		}
		const key = segment.slice(0, colonIndex);
		const value = segment.slice(colonIndex + 1);

		if (!SPEC_KEY_RE.test(key)) {
			return {
				ok: false,
				message: `Invalid token key ${JSON.stringify(key)}; must match ${SPEC_KEY_RE.source}.`,
			};
		}
		if (!SPEC_VALUE_RE.test(value)) {
			return {
				ok: false,
				message: `Invalid token value ${JSON.stringify(value)} for key ${JSON.stringify(key)}; must match ${SPEC_VALUE_RE.source}.`,
			};
		}
		if (seenKeys.has(key)) {
			return { ok: false, message: `Duplicate token key ${JSON.stringify(key)}.` };
		}
		seenKeys.add(key);
		tokens.push({ key, value });
	}

	const normalized = tokens.map((t) => `${t.key}:${t.value}`).join(" | ");
	return { ok: true, normalized, tokens };
}

function unquoteArg(raw: string): string {
	return raw.trim().replace(/^(['"])(.*)\1$/, "$2");
}

function extractHtmlTitle(html: string, fallback: string): string {
	const match = /<title[^>]*>([\s\S]{1,200}?)<\/title>/i.exec(html);
	if (!match) return sanitizeLine(fallback, 120);
	const decoded = match[1]
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'");
	const clean = sanitizeLine(decoded, 120);
	return clean || sanitizeLine(fallback, 120);
}

/** Confine and read an `.html` file inside `repoRoot`, rejecting traversal, outside paths, and symlink escapes. */
function readConfinedHtmlArtifact(repoRoot: string, rawPath: string): ConfineResult {
	const cleaned = unquoteArg(rawPath);
	if (!cleaned) {
		return { ok: false, code: "unsafe_path", message: "Mockup path must not be empty." };
	}
	if (cleaned.includes("\0") || hasTerminalControls(cleaned)) {
		return { ok: false, code: "unsafe_path", message: "Mockup path contains forbidden control characters." };
	}
	const segments = cleaned.split(/[\\/]/);
	if (segments.includes("..")) {
		return { ok: false, code: "unsafe_path", message: `Path traversal is not allowed: ${sanitizeLine(cleaned)}` };
	}

	const resolvedRepoRoot = resolve(repoRoot);
	let realRepoRoot: string;
	try {
		realRepoRoot = realpathSync(resolvedRepoRoot);
	} catch {
		return { ok: false, code: "unsafe_path", message: `Repository root is not accessible: ${sanitizeLine(resolvedRepoRoot)}` };
	}

	const candidate = resolve(resolvedRepoRoot, cleaned);
	const lexRel = relative(resolvedRepoRoot, candidate);
	if (!lexRel || lexRel === "." || lexRel.startsWith("..") || isAbsolute(lexRel)) {
		return { ok: false, code: "unsafe_path", message: `Mockup path escapes repository root: ${sanitizeLine(cleaned)}` };
	}
	if (!candidate.toLowerCase().endsWith(".html")) {
		return { ok: false, code: "invalid_file", message: `Mockup path must be an .html file: ${sanitizeLine(cleaned)}` };
	}

	const lstat = lstatSync(candidate, { throwIfNoEntry: false });
	if (!lstat) {
		return { ok: false, code: "not_found", message: `Mockup file not found: ${sanitizeLine(cleaned)}` };
	}

	let realFile: string;
	try {
		realFile = realpathSync(candidate);
	} catch {
		return { ok: false, code: "unsafe_path", message: `Cannot resolve mockup path (broken symlink?): ${sanitizeLine(cleaned)}` };
	}

	const realRel = relative(realRepoRoot, realFile);
	if (!realRel || realRel === "." || realRel.startsWith("..") || isAbsolute(realRel)) {
		return { ok: false, code: "unsafe_path", message: `Mockup symlink escapes repository root: ${sanitizeLine(cleaned)}` };
	}
	if (!realFile.toLowerCase().endsWith(".html")) {
		return { ok: false, code: "invalid_file", message: `Resolved mockup target must be an .html file: ${sanitizeLine(cleaned)}` };
	}

	const stat = statSync(realFile);
	if (!stat.isFile()) {
		return { ok: false, code: "invalid_file", message: `Mockup path is not a regular file: ${sanitizeLine(cleaned)}` };
	}
	if (stat.size > MAX_MOCKUP_BYTES) {
		return {
			ok: false,
			code: "invalid_file",
			message: `Mockup file exceeds ${MAX_MOCKUP_BYTES} byte limit (${stat.size} bytes).`,
		};
	}

	const buf = readFileSync(realFile);
	return {
		ok: true,
		artifact: {
			absPath: realFile,
			relPath: realRel.split(sep).join("/"),
			html: buf.toString("utf8"),
			artifactSha256: sha256Hex(buf),
		},
	};
}

function listenOnce(server: http.Server, host: string, port: number): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const onErr = (err: NodeJS.ErrnoException) => {
			server.off("listening", onListen);
			reject(err);
		};
		const onListen = () => {
			server.off("error", onErr);
			const addr = server.address() as AddressInfo | null;
			resolvePort(addr ? addr.port : port);
		};
		server.once("error", onErr);
		server.once("listening", onListen);
		server.listen(port, host);
	});
}

function safeTokenEquals(actual: string, expected: string): boolean {
	const a = Buffer.from(actual, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

/**
 * Start a read-only loopback HTML server with a 128-bit random token route, strict `Host` DNS-rebinding
 * check (`isAllowedShowMeHost`), and zero mutating endpoints (`GET` / `HEAD` only).
 */
export async function startLoopbackHtmlServer(opts: LoopbackHtmlServerOptions): Promise<ShowMeServer> {
	const host = opts.host ?? "127.0.0.1";
	if (!ALLOWED_LOOPBACK_BIND_HOSTS.has(host.toLowerCase())) {
		throw new Error(`Loopback HTML server must bind to a loopback host (127.0.0.1, localhost, ::1), got ${JSON.stringify(host)}`);
	}
	const ttlMs = opts.ttlMs ?? 15 * 60_000;
	const token = randomBytes(16).toString("hex");
	const htmlBuf = Buffer.from(opts.html, "utf8");
	const title = sanitizeLine(opts.title ?? "mockup", 120);
	const healthBuf = Buffer.from(
		JSON.stringify({ ok: true, title, sha256: sha256Hex(htmlBuf) }),
		"utf8",
	);
	let boundPort = 0;

	const server = http.createServer((req, res) => {
		for (const [k, v] of Object.entries(MOCKUP_SECURITY_HEADERS)) res.setHeader(k, v);

		if (!isAllowedShowMeHost(req.headers.host, host, boundPort)) {
			res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Forbidden: invalid Host header\n");
			return;
		}

		const method = req.method ?? "GET";
		if (method !== "GET" && method !== "HEAD") {
			res.setHeader("Allow", "GET, HEAD");
			res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("Method Not Allowed\n");
			return;
		}

		const pathname = (req.url ?? "/").split("?")[0];
		const parts = pathname.split("/").filter(Boolean);
		if (parts.length === 1 && safeTokenEquals(parts[0], token)) {
			res.writeHead(200, {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Length": String(htmlBuf.byteLength),
			});
			res.end(method === "HEAD" ? undefined : htmlBuf);
			return;
		}
		if (parts.length === 2 && safeTokenEquals(parts[0], token) && parts[1] === "healthz") {
			res.writeHead(200, {
				"Content-Type": "application/json; charset=utf-8",
				"Content-Length": String(healthBuf.byteLength),
			});
			res.end(method === "HEAD" ? undefined : healthBuf);
			return;
		}

		res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
		res.end("Not Found\n");
	});

	if (opts.port !== undefined) {
		boundPort = await listenOnce(server, host, opts.port);
	} else if (opts.preferredPort !== undefined) {
		try {
			boundPort = await listenOnce(server, host, opts.preferredPort);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
			boundPort = await listenOnce(server, host, 0);
		}
	} else {
		boundPort = await listenOnce(server, host, 0);
	}

	let closed = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const close = (): Promise<void> => {
		if (closed) return Promise.resolve();
		closed = true;
		if (timer) clearTimeout(timer);
		opts.onClose?.();
		return new Promise((resolveClose) => {
			try {
				(server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
			} catch {
				// ignore
			}
			server.close(() => resolveClose());
		});
	};
	if (ttlMs > 0) {
		timer = setTimeout(() => {
			void close();
		}, ttlMs);
		timer.unref();
	}

	const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
	return { url: `http://${urlHost}:${boundPort}/${token}`, host, port: boundPort, token, close };
}

function syncMemoryViews(manager: FlowManager): void {
	const lease = manager.leases.acquire("store");
	try {
		const snapshot = manager.store.loadSnapshot();
		const state = renderStateMarkdown(snapshot, manager.store.listCheckpoints());
		const decision = renderDecisionsMarkdown(snapshot.decisions);
		const finding = renderFindingsMarkdown(snapshot.findings);
		const factoryDir = join(manager.repoRoot, ".factory");
		const memDir = join(factoryDir, "memory");
		for (const dirPath of [factoryDir, memDir]) {
			const st = lstatSync(dirPath, { throwIfNoEntry: false });
			if (st && !st.isDirectory()) throw new Error(`Unsafe memory directory: ${dirPath}`);
		}
		mkdirSync(memDir, { recursive: true });
		for (const [name, text] of [["STATE", state], ["DECISIONS", decision], ["FINDINGS", finding]]) {
			const file = join(memDir, `${name}.md`);
			const tmp = `${file}.${randomUUID()}.tmp`;
			try {
				writeFileSync(tmp, text, { flag: "wx" });
				renameSync(tmp, file);
			} finally {
				rmSync(tmp, { force: true });
			}
		}
	} finally {
		lease.release();
	}
}

/**
 * Human-only settlement helper for visual mockup decisions.
 * Validates `specTokens`, creates a provisional decision in the store, immediately settles it with
 * `settledBy: "human"`, and syncs `.factory/memory/DECISIONS.md` + `ready-card.json`.
 *
 * NEVER expose this function through an agent tool; it must only be invoked from explicit human commands/UI.
 */
export function lockMockupDecision(manager: FlowManager, opts: LockMockupDecisionOptions): DecisionRecord {
	const parsed = parseMockupSpecTokens(opts.specTokens);
	if (!parsed.ok) {
		throw new Error(`Invalid mockup spec tokens: ${parsed.message}`);
	}

	let artifactSha256: string | undefined;
	if (opts.artifactSha256 !== undefined) {
		const trimmedSha = opts.artifactSha256.trim().toLowerCase();
		if (!SHA256_HEX_RE.test(trimmedSha)) {
			throw new Error(`Invalid artifactSha256: expected 64 hex characters, got ${JSON.stringify(opts.artifactSha256)}`);
		}
		artifactSha256 = trimmedSha;
	}

	const date = new Date().toISOString().slice(0, 10);
	const title = sanitizeLine(opts.title?.trim() || "Visual mockup spec lock", 160);
	const proposed = manager.store.proposeDecision({
		date,
		title,
		text: `Locked visual mockup spec: ${parsed.normalized}`,
		proposedBy: "human:/factory mockup lock",
		specTokens: parsed.normalized,
		...(artifactSha256 ? { artifactSha256 } : {}),
		...(opts.ticketKey?.trim() ? { ticketKey: opts.ticketKey.trim() } : {}),
		...(opts.flowId?.trim() ? { flowId: opts.flowId.trim() } : {}),
	});

	const settled = manager.store.settleDecision(proposed.id, {
		outcome: "settled",
		settledBy: "human",
		...(opts.userWords?.trim() ? { userWords: opts.userWords.trim() } : {}),
	});

	manager.store.refreshReadyCard();
	syncMemoryViews(manager);
	return settled;
}

export function getActiveMockupSession(repoRoot: string): ActiveMockupSession | undefined {
	return activeSessions.get(resolve(repoRoot));
}

export async function closeActiveMockupServers(repoRoot?: string): Promise<void> {
	if (repoRoot !== undefined) {
		const key = resolve(repoRoot);
		const existing = activeSessions.get(key);
		if (!existing) return;
		activeSessions.delete(key);
		await existing.server.close();
		return;
	}
	const sessions = [...activeSessions.values()];
	activeSessions.clear();
	await Promise.all(sessions.map((s) => s.server.close()));
}

function formatMockupBanner(session: ActiveMockupSession): string {
	return [
		`Mockup preview ready (${sanitizeLine(session.htmlRelPath)}, sha256:${session.artifactSha256.slice(0, 12)})`,
		`URL: ${session.server.url}`,
		`SSH forward: ssh -N -L ${session.server.port}:127.0.0.1:${session.server.port} <host>`,
		`Lock with: /factory mockup lock <TOKENS>`,
	].join("\n");
}

/**
 * Slash-command handler for `/factory mockup`:
 *  - `/factory mockup <path.html>` or `/factory mockup open <path.html>`
 *  - `/factory mockup lock <KEY:value | ...>`
 *  - `/factory mockup status`
 *  - `/factory mockup close`
 */
export async function openMockup(manager: FlowManager, args: string, ctx: ExtensionContext): Promise<void> {
	const trimmed = args.trim();
	const repoKey = resolve(manager.repoRoot);

	if (!trimmed) {
		const active = activeSessions.get(repoKey);
		if (active) {
			ctx.ui.notify(formatMockupBanner(active), "info");
		} else {
			ctx.ui.notify("Usage: /factory mockup <path.html> | status | close | lock <KEY:value | ...>", "info");
		}
		return;
	}

	if (/^status$/i.test(trimmed)) {
		const active = activeSessions.get(repoKey);
		ctx.ui.notify(active ? formatMockupBanner(active) : "No active mockup preview server.", "info");
		return;
	}

	if (/^close$/i.test(trimmed)) {
		const active = activeSessions.get(repoKey);
		if (!active) {
			ctx.ui.notify("No active mockup preview server.", "info");
			return;
		}
		await closeActiveMockupServers(repoKey);
		ctx.ui.notify(`Closed mockup preview server (${sanitizeLine(active.htmlRelPath)}).`, "info");
		return;
	}

	const lockMatch = /^lock(?:\s+([\s\S]*))?$/i.exec(trimmed);
	if (lockMatch) {
		const rawTokens = (lockMatch[1] ?? "").trim();
		if (!rawTokens) {
			throw new Error("Usage: /factory mockup lock <KEY:value | ...>");
		}
		const active = activeSessions.get(repoKey);
		const settled = lockMockupDecision(manager, {
			specTokens: rawTokens,
			artifactSha256: active?.artifactSha256,
			title: active ? `Mockup lock: ${active.htmlRelPath}` : "Visual mockup spec lock",
			userWords: rawTokens,
		});
		if (active) {
			await closeActiveMockupServers(repoKey);
		}
		const shaSuffix = settled.artifactSha256 ? ` (sha256:${settled.artifactSha256.slice(0, 12)})` : "";
		ctx.ui.notify(
			`Locked mockup decision ${settled.id}: ${settled.specTokens}${shaSuffix}`,
			"info",
		);
		return;
	}

	const openMatch = /^open\s+([\s\S]+)$/i.exec(trimmed);
	const rawPath = openMatch ? openMatch[1].trim() : trimmed;
	const confined = readConfinedHtmlArtifact(manager.repoRoot, rawPath);
	if (!confined.ok) {
		throw new Error(confined.message);
	}

	await closeActiveMockupServers(repoKey);

	const title = extractHtmlTitle(confined.artifact.html, confined.artifact.relPath);
	let session: ActiveMockupSession | undefined;
	const server = await startLoopbackHtmlServer({
		html: confined.artifact.html,
		title,
		onClose: () => {
			if (session && activeSessions.get(repoKey) === session) {
				activeSessions.delete(repoKey);
			}
		},
	});
	session = {
		repoRoot: repoKey,
		server,
		htmlRelPath: confined.artifact.relPath,
		artifactSha256: confined.artifact.artifactSha256,
		title,
		startedAt: new Date().toISOString(),
	};
	activeSessions.set(repoKey, session);
	ctx.ui.notify(formatMockupBanner(session), "info");
}

function loadSnapshotForGate(repoRoot: string): ProjectSnapshot | undefined {
	const config = readProjectConfig(repoRoot);
	if (!config) return undefined;
	let locksDir: string;
	try {
		locksDir = resolveGitCommonLocksDir(repoRoot);
	} catch {
		locksDir = join(repoRoot, ".factory", "runtime", "locks");
	}
	const store = openPresetStore(repoRoot, new FileLeaseManager(locksDir), config.preset);
	return store.loadSnapshot();
}

function resolveGateRepoRoot(cfg: Record<string, unknown>, ctx: GraphExecutionContext): string {
	if (typeof cfg.repoRoot === "string" && cfg.repoRoot.trim().length > 0) {
		return resolve(cfg.repoRoot);
	}
	if (typeof ctx.artifactsDir === "string" && ctx.artifactsDir.trim().length > 0) {
		const candidate = resolve(ctx.artifactsDir);
		try {
			if (readProjectConfig(candidate)) return candidate;
		} catch {
			// Fall through to process.cwd().
		}
	}
	return process.cwd();
}

function findMatchingSettledDecision(
	decisions: readonly DecisionRecord[],
	expectedSha256: string | undefined,
	requiredKeys: readonly string[],
): DecisionRecord | undefined {
	const matches = decisions.filter((d) => {
		if (d.status !== "settled" || d.settledBy !== "human" || d.supersededById) return false;
		if (typeof d.specTokens !== "string") return false;
		const parsed = parseMockupSpecTokens(d.specTokens);
		if (!parsed.ok) return false;
		if (requiredKeys.length > 0) {
			const keys = new Set(parsed.tokens.map((t) => t.key));
			for (const reqKey of requiredKeys) {
				if (!keys.has(reqKey)) return false;
			}
		}
		if (expectedSha256 !== undefined) {
			if (typeof d.artifactSha256 !== "string" || d.artifactSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
				return false;
			}
		}
		return true;
	});

	if (matches.length === 0) return undefined;
	matches.sort((a, b) => {
		const aTime = a.settledAt ?? a.createdAt;
		const bTime = b.settledAt ?? b.createdAt;
		return bTime.localeCompare(aTime) || b.id.localeCompare(a.id);
	});
	return matches[0];
}

function buildNeedsYouReason(opts: {
	title?: string;
	artifactPath?: string;
	expectedSha256?: string;
	requiredKeys: readonly string[];
	detail?: string;
}): string {
	const parts: string[] = [];
	const label = opts.title ? sanitizeLine(opts.title, 80) : "Visual mockup decision";
	parts.push(opts.detail ? `${label}: ${opts.detail}` : `${label} requires human confirmation.`);
	const previewTarget = opts.artifactPath ? sanitizeLine(opts.artifactPath) : "<path.html>";
	parts.push(`Preview with: /factory mockup ${previewTarget}`);
	const tokenHint = opts.requiredKeys.length > 0 ? opts.requiredKeys.map((k) => `${k}:<value>`).join(" | ") : "<TOKENS>";
	parts.push(`Settle with: /factory mockup lock ${tokenHint}`);
	if (opts.expectedSha256) {
		parts.push(`Expected artifact sha256:${opts.expectedSha256.slice(0, 12)}`);
	}
	return parts.join(" · ");
}

/**
 * Graph `gate` (`via: "mockup"`) handler.
 * Never auto-approves a default: resolves to `done` only when a human-settled `DecisionRecord`
 * exists in the project store with valid `specTokens`, satisfying `requiredKeys` and matching
 * `artifactSha256` (derived from confined `artifactPath`, `config.artifactSha256`, or a `SpecRef` input).
 */
export const mockupGate: NodeHandler = async (
	node: NodeSpec,
	inputs: Record<string, ArtifactHandle>,
	ctx: GraphExecutionContext,
): Promise<NodeStepOutcome> => {
	const cfg = (node.config ?? {}) as Record<string, unknown>;
	const repoRoot = resolveGateRepoRoot(cfg, ctx);
	const title = typeof cfg.title === "string" && cfg.title.trim() ? cfg.title.trim() : undefined;
	const artifactPath = typeof cfg.artifactPath === "string" && cfg.artifactPath.trim() ? cfg.artifactPath.trim() : undefined;
	const configSha = typeof cfg.artifactSha256 === "string" && cfg.artifactSha256.trim()
		? cfg.artifactSha256.trim().toLowerCase()
		: undefined;
	if (configSha !== undefined && !SHA256_HEX_RE.test(configSha)) {
		return { status: "failed", error: `Invalid node.config.artifactSha256: ${JSON.stringify(cfg.artifactSha256)}` };
	}

	const requiredKeys: string[] = [];
	if (Array.isArray(cfg.requiredKeys)) {
		for (const rawKey of cfg.requiredKeys) {
			if (typeof rawKey !== "string" || !SPEC_KEY_RE.test(rawKey)) {
				return { status: "failed", error: `Invalid requiredKey in node.config.requiredKeys: ${JSON.stringify(rawKey)}` };
			}
			requiredKeys.push(rawKey);
		}
	}

	const specInput = Object.values(inputs).find((h) => h.kind === "SpecRef");
	let expectedSha256 = configSha;
	let displayArtifactPath = artifactPath;

	if (artifactPath) {
		const confined = readConfinedHtmlArtifact(repoRoot, artifactPath);
		if (!confined.ok) {
			if (confined.code === "not_found") {
				return {
					status: "needs_you",
					reason: buildNeedsYouReason({
						title,
						artifactPath,
						expectedSha256,
						requiredKeys,
						detail: confined.message,
					}),
				};
			}
			return { status: "failed", error: confined.message };
		}
		displayArtifactPath = confined.artifact.relPath;
		if (expectedSha256 && expectedSha256 !== confined.artifact.artifactSha256) {
			return {
				status: "needs_you",
				reason: buildNeedsYouReason({
					title,
					artifactPath: displayArtifactPath,
					expectedSha256: confined.artifact.artifactSha256,
					requiredKeys,
					detail: `artifact content changed (expected ${expectedSha256.slice(0, 12)}, got ${confined.artifact.artifactSha256.slice(0, 12)})`,
				}),
			};
		}
		expectedSha256 = confined.artifact.artifactSha256;
	} else if (!expectedSha256 && specInput) {
		if (specInput.path && specInput.path.toLowerCase().endsWith(".html")) {
			const confined = readConfinedHtmlArtifact(repoRoot, specInput.path);
			if (!confined.ok) {
				if (confined.code === "not_found") {
					return {
						status: "needs_you",
						reason: buildNeedsYouReason({
							title,
							artifactPath: specInput.path,
							expectedSha256: specInput.sha256,
							requiredKeys,
							detail: confined.message,
						}),
					};
				}
				return { status: "failed", error: confined.message };
			}
			displayArtifactPath = confined.artifact.relPath;
			expectedSha256 = confined.artifact.artifactSha256;
		} else {
			expectedSha256 = specInput.sha256.toLowerCase();
		}
	}

	let snapshot: ProjectSnapshot | undefined;
	try {
		snapshot = loadSnapshotForGate(repoRoot);
	} catch (error) {
		return { status: "failed", error: `Failed to load project store: ${error instanceof Error ? error.message : String(error)}` };
	}

	if (!snapshot) {
		return {
			status: "needs_you",
			reason: buildNeedsYouReason({
				title,
				artifactPath: displayArtifactPath,
				expectedSha256,
				requiredKeys,
				detail: "Project store is not initialized (run /factory init first).",
			}),
		};
	}

	const match = findMatchingSettledDecision(snapshot.decisions, expectedSha256, requiredKeys);
	if (!match) {
		return {
			status: "needs_you",
			reason: buildNeedsYouReason({
				title,
				artifactPath: displayArtifactPath,
				expectedSha256,
				requiredKeys,
			}),
		};
	}

	const outputs: Record<string, ArtifactHandle> = {};
	if (node.outputs?.decision === "DecisionRef") {
		outputs.decision = {
			kind: "DecisionRef",
			id: match.id,
			sha256: sha256Hex(canonicalJson(match)),
			summary: match.specTokens,
		};
	}

	return { status: "done", outputs };
};
