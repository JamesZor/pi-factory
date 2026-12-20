/**
 * E5-08 shared pure-Node workflow command controller used by BOTH the headless CLI
 * (`cli/main.ts`) and Pi (`/factory workflow` via `v2/ui/workflow.ts`).
 *
 * Invariants:
 * - Zero `@earendil-works/pi-*` or `typebox` imports.
 * - No second workflow engine: delegates entirely to `WorkflowManager`, existing
 *   tracked spec approvals (`openPresetStore`), and outside-repo `FileTrustStore`.
 * - Approval and reconciliation are strictly interactive human actions bound to
 *   exact shown digests/identities with fresh revalidation before any write.
 * - No `--yes`/env bypass, no `git commit` or branch mutation, no force release,
 *   and no automatic replay.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

import { FileLeaseManager, resolveGitCommonLocksDir } from "../v2/locks.ts";
import { openPresetStore, readProjectConfig } from "../v2/presets/index.ts";
import {
	canonicalJson,
	type ArtifactHandle,
	type AttemptRecord,
	type NodeSpec,
	type RepeatSpec,
	type SubGraphSpec,
} from "../v2/types.ts";
import {
	WorkflowManager,
	WorkflowManagerError,
	createTrustStore,
	loadLocalPolicy,
	resolveRepoId,
	verifyBundleAuthorization,
	type WorkflowPreview,
	type WorkflowRunResult,
	type WorkflowStatusResult,
} from "../v2/workflow/index.ts";
import { assertNotRecursiveDepth } from "./args.ts";
import {
	renderWorkflowApproveAscii,
	renderWorkflowCancelAscii,
	renderWorkflowListAscii,
	renderWorkflowPreviewAscii,
	renderWorkflowReconcileAscii,
	renderWorkflowReconcilePromptAscii,
	renderWorkflowRunAscii,
	renderWorkflowStatusAscii,
	renderWorkflowStatusListAscii,
} from "./ascii.ts";
import {
	CliError,
	EXIT_CODE,
	type ExitCode,
	type ParsedWorkflowCommand,
	type WorkflowApproveView,
	type WorkflowArtifactHandleView,
	type WorkflowAttemptView,
	type WorkflowCancelView,
	type WorkflowFlowSummaryView,
	type WorkflowGraphEdgeView,
	type WorkflowGraphNodeView,
	type WorkflowListItemView,
	type WorkflowListView,
	type WorkflowPreviewView,
	type WorkflowReconcileView,
	type WorkflowRetainedLeaseView,
	type WorkflowRunView,
	type WorkflowStatusView,
	type WorkflowSubgraphView,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const SCRUBBED_GIT_ENV = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_COMMON_DIR",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
] as const;

const SAFE_WF_FILE_RE = /^([A-Za-z0-9_-][A-Za-z0-9_.-]*)\.json$/;
const MAX_WF_DISCOVERY_BYTES = 1024 * 1024;
const PINNING_NOTE =
	"Execution is pinned to the exact commit SHA shown above and staged from a private snapshot outside the checkout (live working tree edits are not executed).";
const REAPPROVAL_TRIGGERS: readonly string[] = [
	"HEAD/commit change",
	"workflow or reachable subgraph spec change",
	"script, prompt, or declared file change",
	"local policy, agent role, binary pin, runtime, or limit change",
	"receipt revocation or expiry",
];

export interface WorkflowPromptResult {
	cancelled: boolean;
	value: string;
}

export interface WorkflowConfirmPrompt {
	/** Returns true ONLY when backed by a real interactive human UI or TTY. */
	isInteractive(): boolean;
	/** Renders sanitized human-readable preview/confirmation details. */
	display(text: string): void;
	/** Prompts the human for a single exact confirmation string. */
	ask(promptText: string): Promise<WorkflowPromptResult>;
}

export interface SignalTarget {
	on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
	off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface ExecuteWorkflowDeps {
	env?: NodeJS.ProcessEnv;
	now?: () => string;
	prompt?: WorkflowConfirmPrompt;
	requestedBy?: string;
	installSignals?: boolean;
	signalTarget?: SignalTarget;
}

export interface WorkflowCommandOutput {
	exitCode: ExitCode;
	json: unknown;
	ascii: string;
}

// --- Error & exit code mapping --------------------------------------------------------

const REFUSED_ERROR_CODES = new Set([
	"missing_receipt",
	"malformed_receipt",
	"repo_mismatch",
	"commit_mismatch",
	"workflow_mismatch",
	"bundle_drift",
	"policy_drift",
	"spec_unapproved",
	"expired",
	"unsafe_path",
	"dirty_input",
	"symlink",
	"submodule",
	"shadowing",
	"isolation_violation",
	"invalid_isolation",
	"runtime_forbidden",
	"runtime_extension_forbidden",
	"role_unconfigured",
	"missing_binary_pin",
	"binary_unpinned",
	"binary_unsafe",
	"bundle_tampered",
	"checkpoint_mismatch",
	"reconciliation_unauthorized",
	"invalid_reconciliation",
	"identity_mismatch",
	"child_still_alive",
	"child_liveness_unknown",
	"lease_still_active",
	"lease_uncertain",
	"recursion_guard",
]);

const NOT_FOUND_ERROR_CODES = new Set([
	"flow_not_found",
	"workflow_not_found",
	"subgraph_not_found",
	"unknown_attempt",
]);

const BUSY_ERROR_CODES = new Set(["flow_busy", "flow_exists"]);

const USAGE_ERROR_CODES = new Set([
	"invalid_flow_id",
	"invalid_workflow_id",
	"invalid_input",
	"missing_input",
	"invalid_spec",
	"invalid_revision",
	"invalid_policy",
	"invalid_gate_via",
	"invalid_node",
	"invalid_edge",
	"invalid_adapter",
	"invalid_artifact",
	"invalid_repeat",
	"invalid_port",
	"invalid_limits",
	"cycle_detected",
	"duplicate_node",
	"dangling_edge",
	"missing_node",
	"type_mismatch",
	"missing_file",
	"size_exceeded",
	"ambiguous_adapter",
	"unsafe_limit",
]);

export function mapWorkflowErrorToCliError(error: unknown): CliError {
	if (error instanceof CliError) return error;
	if (error instanceof WorkflowManagerError) {
		const code = error.code;
		if (BUSY_ERROR_CODES.has(code)) {
			return new CliError(EXIT_CODE.BUSY, code.toUpperCase(), error.message);
		}
		if (NOT_FOUND_ERROR_CODES.has(code)) {
			return new CliError(EXIT_CODE.NOT_FOUND, code.toUpperCase(), error.message);
		}
		if (REFUSED_ERROR_CODES.has(code)) {
			return new CliError(EXIT_CODE.REFUSED, code.toUpperCase(), error.message);
		}
		if (USAGE_ERROR_CODES.has(code)) {
			return new CliError(EXIT_CODE.USAGE, code.toUpperCase(), error.message);
		}
		return new CliError(EXIT_CODE.REFUSED, code.toUpperCase(), error.message);
	}
	const message = error instanceof Error ? error.message : String(error);
	return new CliError(EXIT_CODE.ERROR, "WORKFLOW_ERROR", message);
}

function mapRunStatusToExitCode(status: string, interruptedSignal?: "SIGINT" | "SIGTERM"): ExitCode {
	if (interruptedSignal === "SIGINT") return EXIT_CODE.SIGINT;
	if (interruptedSignal === "SIGTERM") return EXIT_CODE.SIGTERM;
	if (status === "completed") return EXIT_CODE.OK;
	if (status === "needs_you" || status === "paused") return EXIT_CODE.NEEDS_YOU;
	return EXIT_CODE.ERROR;
}

// --- Git helpers (strictly read-only, scrubbed env) -----------------------------------

function cleanGitEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv, GIT_TERMINAL_PROMPT: "0" };
	for (const key of SCRUBBED_GIT_ENV) delete env[key];
	return env;
}

async function resolveGitRoot(cwd: string, baseEnv: NodeJS.ProcessEnv): Promise<string> {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["-C", cwd, "--no-optional-locks", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
			{ encoding: "utf8", env: cleanGitEnv(baseEnv), timeout: 10_000 },
		);
		const top = stdout.trim();
		if (!top) {
			throw new CliError(EXIT_CODE.REFUSED, "GIT_REQUIRED", `Directory is not inside a Git repository: ${cwd}`);
		}
		return path.resolve(top);
	} catch (err) {
		if (err instanceof CliError) throw err;
		throw new CliError(EXIT_CODE.REFUSED, "GIT_REQUIRED", `Workflow commands require a Git repository: ${cwd}`);
	}
}

async function gitReadStdout(
	repoRoot: string,
	args: readonly string[],
	baseEnv: NodeJS.ProcessEnv,
): Promise<{ ok: true; stdout: Buffer } | { ok: false; stderr: string }> {
	try {
		const { stdout } = await execFileAsync(
			"git",
			["-C", repoRoot, "--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
			{ encoding: "buffer", env: cleanGitEnv(baseEnv), maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
		);
		return { ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "") };
	} catch (err) {
		const stderr = (err as { stderr?: Buffer | string })?.stderr;
		return { ok: false, stderr: Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? (err as Error)?.message ?? err) };
	}
}

// --- Terminal interactive prompt (real TTY only, zero bypass) -------------------------

export function createTtyConfirmPrompt(opts: {
	input?: NodeJS.ReadableStream & { isTTY?: boolean };
	output?: NodeJS.WritableStream & { isTTY?: boolean };
	promptStream?: NodeJS.WritableStream & { isTTY?: boolean };
	format?: "ascii" | "json";
} = {}): WorkflowConfirmPrompt {
	const input = opts.input ?? process.stdin;
	const displayStream = opts.promptStream ?? (opts.format === "json" ? process.stderr : process.stdout);
	return {
		isInteractive(): boolean {
			return input.isTTY === true && displayStream.isTTY === true;
		},
		display(text: string): void {
			displayStream.write(`${text}\n`);
		},
		ask(promptText: string): Promise<WorkflowPromptResult> {
			if (input.isTTY !== true || displayStream.isTTY !== true) {
				return Promise.resolve({ cancelled: true, value: "" });
			}
			return new Promise((resolvePromise) => {
				let settled = false;
				const finish = (result: WorkflowPromptResult): void => {
					if (settled) return;
					settled = true;
					rl.removeListener("SIGINT", onSigInt);
					rl.removeListener("close", onClose);
					process.removeListener("SIGINT", onSigInt);
					rl.close();
					resolvePromise(result);
				};
				const onSigInt = (): void => {
					displayStream.write("\n");
					finish({ cancelled: true, value: "" });
				};
				const onClose = (): void => {
					finish({ cancelled: true, value: "" });
				};
				process.once("SIGINT", onSigInt);
				const rl = readline.createInterface({
					input,
					terminal: false,
				});
				rl.once("SIGINT", onSigInt);
				rl.once("close", onClose);
				rl.once("line", (line: string) => {
					finish({ cancelled: false, value: line });
				});
				displayStream.write(promptText);
			});
		},
	};
}

// --- Pure view-model builders ---------------------------------------------------------

function summarizeRepeat(repeat: RepeatSpec | undefined): string[] | undefined {
	if (!repeat) return undefined;
	const lines = [`repeat: maxIterations=${repeat.maxIterations} untilVerdict=${repeat.untilVerdict}`];
	const carryKeys = Object.keys(repeat.carry).sort();
	if (carryKeys.length > 0) {
		lines.push(`carry: ${carryKeys.map((k) => `${k}<-${repeat.carry[k]}`).join(", ")}`);
	}
	return lines;
}

function nodeDetail(node: NodeSpec): string {
	switch (node.kind) {
		case "agent":
			return node.adapter ? `adapter=${node.adapter}` : node.impl;
		case "gate":
			return node.adapter ? `adapter=${node.adapter}` : node.via;
		case "loop":
			return node.over === "repeat" && node.repeat
				? `repeat:${node.subgraph} max=${node.repeat.maxIterations} until=${node.repeat.untilVerdict}`
				: `${node.over}:${node.subgraph}`;
		case "memory":
			return `${node.op}:${node.tier}`;
	}
}

function buildGraphNodes(nodes: readonly NodeSpec[]): WorkflowGraphNodeView[] {
	return nodes.map((n) => ({
		id: n.id,
		kind: n.kind,
		detail: nodeDetail(n),
	}));
}

function buildGraphEdges(edges: SubGraphSpec["edges"]): WorkflowGraphEdgeView[] {
	return edges.map((edge) => {
		const view: WorkflowGraphEdgeView = {
			from: edge[0],
			to: edge[1],
		};
		const opts = edge[2];
		if (opts?.when) view.when = opts.when;
		if (opts?.onSkipped) view.onSkipped = opts.onSkipped;
		return view;
	});
}

function buildSubgraphViews(preview: WorkflowPreview): WorkflowSubgraphView[] {
	const repeatBySubgraph = new Map<string, RepeatSpec>();
	const collectRepeats = (spec: SubGraphSpec): void => {
		for (const n of spec.nodes) {
			if (n.kind === "loop" && n.over === "repeat" && n.repeat && !repeatBySubgraph.has(n.subgraph)) {
				repeatBySubgraph.set(n.subgraph, n.repeat);
			}
		}
	};
	collectRepeats(preview.bundle.workflow);
	for (const sg of preview.bundle.subgraphs.values()) {
		collectRepeats(sg);
	}
	const views: WorkflowSubgraphView[] = [];
	const sortedIds = [...preview.bundle.subgraphs.keys()].sort();
	for (const id of sortedIds) {
		const sg = preview.bundle.subgraphs.get(id)!;
		const view: WorkflowSubgraphView = {
			id: sg.id,
			label: sg.label,
			inputs: { ...sg.inputs },
			outputs: { ...sg.outputs },
			nodes: buildGraphNodes(sg.nodes),
			edges: buildGraphEdges(sg.edges),
		};
		const repeatSummary = summarizeRepeat(repeatBySubgraph.get(id));
		if (repeatSummary) view.repeatSummary = repeatSummary;
		views.push(view);
	}
	return views;
}

function buildPreviewView(
	preview: WorkflowPreview,
	requestedRev: string,
	isSpecApproved: (specId: string, sha256: string) => boolean,
): WorkflowPreviewView {
	const auth = preview.authorization;
	return {
		repoId: preview.repoId,
		repoRoot: preview.repoRoot,
		workflowId: preview.workflowId,
		requestedRev,
		commitSha: preview.commitSha,
		isolation: preview.manifest.isolation,
		policyPath: preview.policyPath,
		policySha256: preview.policySha256,
		workflowSha256: preview.manifest.workflowSha256,
		bundleSha256: preview.manifest.bundleSha256,
		authorization: auth.ok
			? {
					ok: true,
					receiptId: auth.receipt.receiptId,
					receiptDigest: auth.receipt.digest,
					approvedAt: auth.receipt.approvedAt,
					...(auth.receipt.expiresAt !== undefined ? { expiresAt: auth.receipt.expiresAt } : {}),
			  }
			: {
					ok: false,
					code: auth.code,
					message: auth.message,
			  },
		pinningNote: PINNING_NOTE,
		reapprovalTriggers: [...REAPPROVAL_TRIGGERS],
		inputs: { ...preview.bundle.workflow.inputs },
		outputs: { ...preview.bundle.workflow.outputs },
		graph: {
			nodes: buildGraphNodes(preview.bundle.workflow.nodes),
			edges: buildGraphEdges(preview.bundle.workflow.edges),
			subgraphs: buildSubgraphViews(preview),
		},
		requiredSpecApprovals: preview.requiredSpecApprovals.map((spec) => ({
			kind: spec.kind,
			id: spec.id,
			relPath: spec.relPath ?? "",
			sha256: spec.sha256,
			approved: isSpecApproved(spec.id, spec.sha256),
		})),
		files: preview.manifest.files.map((f) => ({
			role: f.role,
			relPath: f.relPath,
			bytes: f.bytes,
			mode: (f.mode & 0o777).toString(8).padStart(3, "0"),
			sha256: f.sha256,
		})),
		adapters: preview.adapters.map((a) => {
			const resolved = preview.bundle.adapters.get(a.id);
			const base = {
				id: a.id,
				kind: a.kind,
				specSha256: a.specSha256,
				executableOrRole: a.executableOrRole,
				...(a.resource !== undefined ? { resource: a.resource } : {}),
				...(a.capacity !== undefined ? { capacity: a.capacity } : {}),
				timeoutMs: a.timeoutMs,
				maxOutputBytes: a.maxOutputBytes,
				...(a.maxPromptBytes !== undefined ? { maxPromptBytes: a.maxPromptBytes } : {}),
				replayPolicy: a.replayPolicy,
			};
			if (!resolved) return base;
			const io = {
				inputs: { ...resolved.spec.inputs },
				outputs: { ...resolved.spec.outputs },
			};
			if (resolved.kind === "command") {
				return {
					...base,
					...io,
					runtimeId: resolved.runtimeId,
					scriptRelPath: resolved.scriptRelPath,
					scriptSha256: resolved.scriptSha256,
					args: [...(resolved.spec.args ?? [])],
					...(resolved.spec.rejectExitCodes ? { rejectExitCodes: [...resolved.spec.rejectExitCodes] } : {}),
					maxStdioBytes: resolved.effectiveMaxStdioBytes,
				};
			}
			// Agent adapter: include role/runner/model/binary/prompt and env var NAMES only (never values).
			return {
				...base,
				...io,
				role: resolved.roleProfile.role,
				runner: resolved.roleProfile.runner,
				model: resolved.roleProfile.model,
				...(resolved.roleProfile.binaryPath !== undefined ? { binaryPath: resolved.roleProfile.binaryPath } : {}),
				promptRelPath: resolved.promptRelPath,
				promptSha256: resolved.promptSha256,
				...(resolved.roleProfile.envAllowlist && resolved.roleProfile.envAllowlist.length > 0
					? { envAllowlist: [...resolved.roleProfile.envAllowlist] }
					: {}),
			};
		}),
		pinnedAgentBinaries: { ...preview.pinnedAgentBinaries },
		effectiveLimits: { ...preview.effectiveLimits },
	};
}

function handleToView(port: string, handle: ArtifactHandle): WorkflowArtifactHandleView {
	const view: WorkflowArtifactHandleView = {
		port,
		kind: handle.kind,
		path: handle.path ?? "",
		sha256: handle.sha256,
	};
	if (handle.bytes !== undefined) view.bytes = handle.bytes;
	if (handle.summary !== undefined) view.summary = handle.summary;
	return view;
}

function attemptToView(a: AttemptRecord): WorkflowAttemptView {
	const view: WorkflowAttemptView = {
		attemptId: a.identity.attemptId,
		nodeKey: a.identity.nodeKey,
		status: a.status,
	};
	if (a.spawnState !== undefined) view.spawnState = a.spawnState;
	if (a.pid !== undefined) view.pid = a.pid;
	if (a.pgid !== undefined) view.pgid = a.pgid;
	if (a.effectUncertain !== undefined) view.effectUncertain = a.effectUncertain;
	if (a.errorCode !== undefined) view.errorCode = a.errorCode;
	if (a.resourceLeaseId !== undefined) view.resourceLeaseId = a.resourceLeaseId;
	return view;
}

function statusToView(st: WorkflowStatusResult): WorkflowStatusView {
	const meta = st.checkpoint.workflowMeta;
	const inputs: WorkflowArtifactHandleView[] = [];
	if (meta?.inputs && typeof meta.inputs === "object" && !Array.isArray(meta.inputs)) {
		for (const port of Object.keys(meta.inputs).sort()) {
			const h = meta.inputs[port] as ArtifactHandle | undefined;
			if (h && typeof h === "object" && typeof h.path === "string" && typeof h.sha256 === "string") {
				inputs.push(handleToView(port, h));
			}
		}
	}
	const outputs: Array<WorkflowArtifactHandleView & { nodeId: string }> = [];
	if (st.checkpoint.nodes && typeof st.checkpoint.nodes === "object") {
		for (const nodeId of Object.keys(st.checkpoint.nodes).sort()) {
			const node = st.checkpoint.nodes[nodeId];
			if (!node?.outputs || typeof node.outputs !== "object") continue;
			for (const port of Object.keys(node.outputs).sort()) {
				const h = node.outputs[port];
				if (h && typeof h === "object" && typeof h.path === "string" && typeof h.sha256 === "string") {
					outputs.push({ nodeId, ...handleToView(port, h) });
				}
			}
		}
	}
	const leases: WorkflowRetainedLeaseView[] = st.retainedCapacity.leases.map((l) => ({
		leaseId: l.leaseId,
		resourceName: l.resourceName,
		slotIndex: l.slotIndex,
		capacity: l.capacity,
		attemptId: l.attemptId,
		ownerPid: l.ownerPid,
		ownerHost: l.ownerHost,
		...(l.spawnState !== undefined ? { spawnState: l.spawnState } : {}),
		...(l.childPid !== undefined ? { childPid: l.childPid } : {}),
		...(l.childPgid !== undefined ? { childPgid: l.childPgid } : {}),
		uncertain: l.uncertain,
		...(l.reason !== undefined ? { reason: l.reason } : {}),
		liveness: l.liveness,
		terminalAttempt: l.terminalAttempt,
	}));
	return {
		flowId: st.flowId,
		repoId: st.repoId,
		workflowId: st.workflowId,
		recordedStatus: st.recordedStatus,
		effectiveStatus: st.effectiveStatus,
		...(meta?.commitSha !== undefined ? { commitSha: meta.commitSha } : {}),
		...(meta?.bundleSha256 !== undefined ? { bundleSha256: meta.bundleSha256 } : {}),
		...(meta?.policySha256 !== undefined ? { policySha256: meta.policySha256 } : {}),
		...(meta?.receiptDigest !== undefined ? { receiptDigest: meta.receiptDigest } : {}),
		ownership: {
			state: st.ownership.state,
			lockPath: st.ownership.lockPath,
			isCurrentProcess: st.ownership.isCurrentProcess,
			...(st.ownership.pid !== undefined ? { pid: st.ownership.pid } : {}),
			...(st.ownership.host !== undefined ? { host: st.ownership.host } : {}),
			...(st.ownership.createdAt !== undefined ? { createdAt: st.ownership.createdAt } : {}),
			...(st.ownership.reason !== undefined ? { reason: st.ownership.reason } : {}),
		},
		teardown: {
			requested: st.teardown.requested,
			state: st.teardown.state,
			...(st.teardown.reason !== undefined ? { reason: st.teardown.reason } : {}),
			...(st.teardown.requestedAt !== undefined ? { requestedAt: st.teardown.requestedAt } : {}),
			...(st.teardown.requestedBy !== undefined ? { requestedBy: st.teardown.requestedBy } : {}),
			unconfirmedReasons: [...st.teardown.unconfirmedReasons],
		},
		artifacts: {
			state: st.artifacts.state,
			checkedInputs: st.artifacts.checkedInputs,
			verifiedInputs: st.artifacts.verifiedInputs,
			checkedOutputs: st.artifacts.checkedOutputs,
			verifiedOutputs: st.artifacts.verifiedOutputs,
			issues: st.artifacts.issues.map((i) => ({ ...i })),
			unverifiedReasons: [...st.artifacts.unverifiedReasons],
		},
		retainedCapacity: {
			count: st.retainedCapacity.count,
			resources: [...st.retainedCapacity.resources],
			uncertainCount: st.retainedCapacity.uncertainCount,
			unresolvedCount: st.retainedCapacity.unresolvedCount,
			liveCount: st.retainedCapacity.liveCount,
			exitedTerminalCount: st.retainedCapacity.exitedTerminalCount,
			leases,
		},
		processIdentity: {
			unresolvedCount: st.processIdentity.unresolvedCount,
			liveCount: st.processIdentity.liveCount,
			unknownCount: st.processIdentity.unknownCount,
			exitedCount: st.processIdentity.exitedCount,
			entries: st.processIdentity.entries.map((e) => ({ ...e })),
		},
		inputs,
		outputs,
		openAttempts: st.openAttempts.map(attemptToView),
		uncertainAttempts: st.uncertainAttempts.map(attemptToView),
		artifactsDir: st.artifactsDir,
		checkpointPath: st.checkpointPath,
		updatedAt: st.checkpoint.updatedAt,
	};
}

function statusToSummaryView(st: WorkflowStatusResult): WorkflowFlowSummaryView {
	return {
		flowId: st.flowId,
		workflowId: st.workflowId,
		recordedStatus: st.recordedStatus,
		effectiveStatus: st.effectiveStatus,
		ownershipState: st.ownership.state,
		artifactsState: st.artifacts.state,
		retainedLeases: st.retainedCapacity.count,
		uncertainAttempts: st.uncertainAttempts.length,
		cancelRequested: st.teardown.requested,
		teardownState: st.teardown.state,
		updatedAt: st.checkpoint.updatedAt,
	};
}

function runResultToView(res: WorkflowRunResult, exitCode: ExitCode): WorkflowRunView {
	const outputs: WorkflowArtifactHandleView[] = [];
	for (const port of Object.keys(res.outputs).sort()) {
		outputs.push(handleToView(port, res.outputs[port]!));
	}
	return {
		ok: res.status === "completed" && exitCode === EXIT_CODE.OK,
		exitCode,
		flowId: res.flowId,
		repoId: res.repoId,
		workflowId: res.workflowId,
		commitSha: res.commitSha,
		bundleSha256: res.bundleSha256,
		policySha256: res.policySha256,
		receiptDigest: res.receiptDigest,
		status: res.status,
		...(res.error !== undefined ? { error: res.error } : {}),
		issues: res.issues.map((i) => ({
			code: i.code,
			message: i.message,
			...(i.nodeId !== undefined ? { nodeId: i.nodeId } : {}),
		})),
		outputs,
		artifactsDir: res.artifactsDir,
		checkpointPath: res.checkpointPath,
	};
}

function previewFingerprint(preview: WorkflowPreview): string {
	return canonicalJson({
		repoId: preview.repoId,
		workflowId: preview.workflowId,
		commitSha: preview.commitSha,
		workflowSha256: preview.manifest.workflowSha256,
		bundleSha256: preview.manifest.bundleSha256,
		policySha256: preview.policySha256,
		specs: preview.requiredSpecApprovals,
		files: preview.manifest.files,
		adapters: preview.adapters,
		effectiveLimits: preview.effectiveLimits,
		pinnedAgentBinaries: preview.pinnedAgentBinaries,
	});
}

function readSpecApprovedReadOnly(repoRoot: string): (specId: string, sha256: string) => boolean {
	let initialized = false;
	try {
		initialized = readProjectConfig(repoRoot) !== undefined;
	} catch {
		return () => false;
	}
	if (!initialized) return () => false;
	try {
		const leases = new FileLeaseManager(resolveGitCommonLocksDir(repoRoot));
		const store = openPresetStore(repoRoot, leases);
		return (specId: string, sha256: string) => {
			try {
				return store.isSpecApproved(specId, sha256);
			} catch {
				return false;
			}
		};
	} catch {
		return () => false;
	}
}

function parseWorkflowHeader(raw: Buffer, expectedId: string): { valid: true; isolation?: string; label?: string } | { valid: false; error: string } {
	if (raw.byteLength > MAX_WF_DISCOVERY_BYTES) {
		return { valid: false, error: `file exceeds ${MAX_WF_DISCOVERY_BYTES} bytes` };
	}
	try {
		const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown> | null;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { valid: false, error: "workflow JSON must be an object" };
		}
		if (parsed.id !== expectedId) {
			return { valid: false, error: `declared id '${String(parsed.id)}' does not match filename '${expectedId}'` };
		}
		const isolation = typeof parsed.isolation === "string" ? parsed.isolation : undefined;
		const label = typeof parsed.label === "string" ? parsed.label : undefined;
		return { valid: true, isolation, label };
	} catch (err) {
		return { valid: false, error: (err as Error).message };
	}
}

// --- Workflow list (strictly read-only) -----------------------------------------------

async function executeList(
	repoRoot: string,
	requestedRev: string,
	baseEnv: NodeJS.ProcessEnv,
	now: () => string,
): Promise<WorkflowCommandOutput> {
	const repoId = resolveRepoId(repoRoot);
	let storeInitialized = false;
	try {
		storeInitialized = readProjectConfig(repoRoot) !== undefined;
	} catch {
		storeInitialized = false;
	}

	const revRes = await gitReadStdout(repoRoot, ["rev-parse", "--verify", `${requestedRev}^{commit}`], baseEnv);
	const commitSha = revRes.ok ? revRes.stdout.toString("utf8").trim() : undefined;

	const dirtyPaths = new Set<string>();
	const statusRes = await gitReadStdout(repoRoot, ["status", "--porcelain=v1", "-z", "--", ".factory/workflows"], baseEnv);
	if (statusRes.ok) {
		const entries = statusRes.stdout.toString("utf8").split("\0");
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i]!;
			if (entry.length < 4) continue;
			dirtyPaths.add(entry.slice(3));
			if (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C") {
				const orig = entries[i + 1];
				if (orig) dirtyPaths.add(orig);
				i++;
			}
		}
	}

	const items = new Map<string, WorkflowListItemView>();
	if (commitSha) {
		const lsRes = await gitReadStdout(repoRoot, ["ls-tree", "-z", commitSha, "--", ".factory/workflows/"], baseEnv);
		if (lsRes.ok) {
			for (const entry of lsRes.stdout.toString("utf8").split("\0")) {
				if (!entry) continue;
				const tab = entry.indexOf("\t");
				if (tab === -1) continue;
				const header = entry.slice(0, tab).split(" ");
				const mode = header[0];
				const type = header[1];
				const relPath = entry.slice(tab + 1);
				const baseName = path.posix.basename(relPath);
				const m = SAFE_WF_FILE_RE.exec(baseName);
				if (!m) continue;
				const id = m[1]!;
				const dirty = dirtyPaths.has(relPath);
				if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
					items.set(id, {
						id,
						relPath,
						source: "committed",
						dirty,
						valid: false,
						error: `unsupported git entry mode ${mode ?? "?"}`,
					});
					continue;
				}
				const blobRes = await gitReadStdout(repoRoot, ["show", `${commitSha}:${relPath}`], baseEnv);
				if (!blobRes.ok) {
					items.set(id, {
						id,
						relPath,
						source: "committed",
						dirty,
						valid: false,
						error: blobRes.stderr.trim() || "failed to read committed spec",
					});
					continue;
				}
				const hdr = parseWorkflowHeader(blobRes.stdout, id);
				items.set(id, {
					id,
					relPath,
					source: "committed",
					dirty,
					valid: hdr.valid,
					...(hdr.valid && hdr.isolation ? { isolation: hdr.isolation } : {}),
					...(hdr.valid && hdr.label ? { label: hdr.label } : {}),
					...(!hdr.valid ? { error: hdr.error } : {}),
				});
			}
		}
	}

	// Inspect working-tree-only workflow specs safely (no symlink traversal, never writes).
	const wfDir = path.join(repoRoot, ".factory", "workflows");
	try {
		const dirSt = fs.lstatSync(wfDir, { throwIfNoEntry: false });
		if (dirSt && !dirSt.isSymbolicLink() && dirSt.isDirectory()) {
			for (const dirent of fs.readdirSync(wfDir, { withFileTypes: true })) {
				const m = SAFE_WF_FILE_RE.exec(dirent.name);
				if (!m) continue;
				const id = m[1]!;
				if (items.has(id)) continue;
				const relPath = `.factory/workflows/${dirent.name}`;
				const absPath = path.join(wfDir, dirent.name);
				const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
				if (!st || st.isSymbolicLink() || !st.isFile()) {
					items.set(id, {
						id,
						relPath,
						source: "working_tree_only",
						dirty: true,
						valid: false,
						error: "symlink or non-regular file rejected",
					});
					continue;
				}
				const raw = fs.readFileSync(absPath);
				const hdr = parseWorkflowHeader(raw, id);
				items.set(id, {
					id,
					relPath,
					source: "working_tree_only",
					dirty: true,
					valid: hdr.valid,
					...(hdr.valid && hdr.isolation ? { isolation: hdr.isolation } : {}),
					...(hdr.valid && hdr.label ? { label: hdr.label } : {}),
					...(!hdr.valid ? { error: hdr.error } : {}),
				});
			}
		}
	} catch {
		// Read-only best effort for working-tree discovery.
	}

	let flows: WorkflowFlowSummaryView[] = [];
	try {
		const manager = new WorkflowManager(repoRoot, { env: baseEnv, now });
		if (fs.lstatSync(manager.paths.repoFlowsDir, { throwIfNoEntry: false })) {
			const flowStatuses = await manager.listFlows();
			flows = flowStatuses.map(statusToSummaryView);
		}
	} catch {
		// Listing workflows stays usable even if private state dir is unconfigured or empty.
	}

	const view: WorkflowListView = {
		repoRoot,
		repoId,
		rev: requestedRev,
		...(commitSha ? { commitSha } : {}),
		storeInitialized,
		workflows: [...items.values()].sort((a, b) => a.id.localeCompare(b.id)),
		flows,
	};
	return {
		exitCode: EXIT_CODE.OK,
		json: view,
		ascii: renderWorkflowListAscii(view),
	};
}

// --- Main workflow executor -----------------------------------------------------------

export async function executeWorkflowCommand(
	cmd: ParsedWorkflowCommand,
	deps: ExecuteWorkflowDeps = {},
): Promise<WorkflowCommandOutput> {
	const baseEnv = deps.env ?? process.env;
	const now = deps.now ?? (() => new Date().toISOString());
	const requestedBy = deps.requestedBy ?? "cli";
	const prompt = deps.prompt ?? createTtyConfirmPrompt({ format: cmd.format });

	// Enforce recursion guard on all state-changing or interactive workflow operations.
	if (
		cmd.action === "approve" ||
		cmd.action === "reconcile" ||
		cmd.action === "run" ||
		cmd.action === "resume" ||
		cmd.action === "cancel"
	) {
		assertNotRecursiveDepth(baseEnv);
	}

	const repoRoot = await resolveGitRoot(cmd.cwd, baseEnv);

	try {
		if (cmd.action === "list") {
			return await executeList(repoRoot, cmd.rev ?? "HEAD", baseEnv, now);
		}

		const manager = new WorkflowManager(repoRoot, { env: baseEnv, now });

		if (cmd.action === "preview") {
			const requestedRev = cmd.rev ?? "HEAD";
			const preview = await manager.preview({
				workflowId: cmd.workflowId,
				rev: requestedRev,
			});
			const view = buildPreviewView(preview, requestedRev, readSpecApprovedReadOnly(repoRoot));
			return {
				exitCode: EXIT_CODE.OK,
				json: view,
				ascii: renderWorkflowPreviewAscii(view),
			};
		}

		if (cmd.action === "approve") {
			if (!prompt.isInteractive()) {
				throw new CliError(
					EXIT_CODE.REFUSED,
					"NON_INTERACTIVE",
					"Refused: 'workflow approve' requires an interactive terminal or Pi user UI. No unattended approval is allowed.",
				);
			}
			const config = readProjectConfig(repoRoot);
			if (!config) {
				throw new CliError(
					EXIT_CODE.NOT_FOUND,
					"FACTORY_NOT_INITIALIZED",
					"Project tracker not initialized (.factory/config.json missing). Run 'pi-factory init' first before approving workflows.",
				);
			}

			const requestedRev = cmd.rev ?? "HEAD";
			const initialPreview = await manager.preview({
				workflowId: cmd.workflowId,
				rev: requestedRev,
			});
			const initialFingerprint = previewFingerprint(initialPreview);
			const initialView = buildPreviewView(initialPreview, requestedRev, readSpecApprovedReadOnly(repoRoot));
			const renderedPreview = renderWorkflowPreviewAscii(initialView);
			prompt.display(renderedPreview);

			// Inspect any existing local receipt before prompting so operators see clear
			// replacement warnings (different bundle/expired/malformed) or reuse guidance.
			const trustStore = createTrustStore({
				receiptsDir: manager.paths.receiptsDir,
				repoRoot,
			});
			const checkTime = now();
			const existingReceiptMatches = (r: {
				repoId: string;
				workflowId: string;
				commitSha: string;
				workflowSha256: string;
				bundleSha256: string;
				policySha256: string;
				expiresAt?: string;
			}, p: WorkflowPreview, atIso: string): { matches: boolean; expired: boolean } => {
				const matches =
					r.repoId === p.repoId &&
					r.workflowId === p.workflowId &&
					r.commitSha === p.commitSha &&
					r.workflowSha256 === p.manifest.workflowSha256 &&
					r.bundleSha256 === p.manifest.bundleSha256 &&
					r.policySha256 === p.policySha256;
				const expired = r.expiresAt !== undefined && (!Number.isFinite(Date.parse(r.expiresAt)) || Date.parse(atIso) >= Date.parse(r.expiresAt));
				return { matches, expired };
			};
			const existingBefore = trustStore.readReceipt(initialPreview.repoId, initialPreview.workflowId);
			let warnedReplacement = false;
			if (existingBefore) {
				const cmp = checkTime ? existingReceiptMatches(existingBefore, initialPreview, checkTime) : { matches: false, expired: false };
				if (cmp.matches && !cmp.expired) {
					prompt.display(
						`Note: A valid matching local receipt (${existingBefore.receiptId}) already exists for this exact bundle. Confirming will record any missing tracked spec approvals and reuse that receipt (preserving receiptDigest and expiry).`,
					);
				} else {
					warnedReplacement = true;
					const reason = cmp.expired ? "expired" : "different commit/bundle/policy";
					prompt.display(
						`WARNING: Replacing existing prior receipt ${existingBefore.receiptId} (${reason}, commit=${existingBefore.commitSha.slice(0, 12)}, bundle=${existingBefore.bundleSha256.slice(0, 12)}). Earlier runs pinned to the prior receipt may no longer resume.`,
					);
				}
			} else if (
				!initialPreview.authorization.ok &&
				(initialPreview.authorization.code === "malformed_receipt" || initialPreview.authorization.code === "unsafe_path")
			) {
				warnedReplacement = true;
				prompt.display(
					`WARNING: Existing local receipt is unreadable (${initialPreview.authorization.code}). Confirming will replace it and earlier runs may no longer resume.`,
				);
			}

			prompt.display(
				`To approve this exact pinned bundle (${initialPreview.commitSha.slice(0, 12)}), type the full bundle SHA-256 digest shown above:`,
			);

			const answer = await prompt.ask("bundleSha256> ");
			if (answer.cancelled) {
				throw new CliError(
					EXIT_CODE.REFUSED,
					"APPROVAL_CANCELLED",
					"Approval cancelled; no spec approvals or local receipts were written.",
				);
			}
			const entered = answer.value.trim();
			if (entered !== initialPreview.manifest.bundleSha256) {
				throw new CliError(
					EXIT_CODE.REFUSED,
					"DIGEST_MISMATCH",
					"Entered digest did not match the preview bundleSha256; no spec approvals or local receipts were written.",
				);
			}

			// Freshly recompute preview for the SAME requested revision (catches HEAD move, dirty edits, policy/binary drift).
			const freshPreview = await manager.preview({
				workflowId: cmd.workflowId,
				rev: requestedRev,
			});
			if (previewFingerprint(freshPreview) !== initialFingerprint) {
				throw new CliError(
					EXIT_CODE.REFUSED,
					"APPROVAL_DRIFT",
					"Workflow bundle, commit revision, or local policy changed during confirmation; approval refused with no writes.",
				);
			}

			// Re-verify project config wasn't removed during prompt.
			if (!readProjectConfig(repoRoot)) {
				throw new CliError(
					EXIT_CODE.REFUSED,
					"APPROVAL_DRIFT",
					"Project configuration disappeared during confirmation; approval refused with no writes.",
				);
			}

			// Record tracked approvals for ALL reachable specs (never runs git commit or changes branches).
			const leases = new FileLeaseManager(resolveGitCommonLocksDir(repoRoot));
			const store = openPresetStore(repoRoot, leases);
			const approvedSpecs: WorkflowApproveView["approvedSpecs"] = [];
			for (const spec of freshPreview.requiredSpecApprovals) {
				const already = store.isSpecApproved(spec.id, spec.sha256);
				if (!already) {
					store.approveSpec(spec.id, spec.sha256);
				}
				approvedSpecs.push({
					kind: spec.kind,
					id: spec.id,
					sha256: spec.sha256,
					newlyApproved: !already,
				});
			}

			// Now that tracked approvals exist in this checkout, reuse an existing valid exact matching
			// private receipt (preserving receiptId, digest, and expiry) instead of stranding prior runs.
			const approvedAt = now();
			const livePolicy = loadLocalPolicy({
				policyPath: manager.paths.policyPath,
				env: baseEnv,
				repoRoot,
			});
			const reauth = verifyBundleAuthorization({
				bundle: freshPreview.bundle,
				trustStore,
				isSpecApproved: (specId, sha256) => store.isSpecApproved(specId, sha256),
				policy: livePolicy,
				now: approvedAt,
			});

			let receipt;
			let receiptReused = false;
			if (reauth.ok) {
				receipt = reauth.receipt;
				receiptReused = true;
			} else {
				const existingNow = trustStore.readReceipt(freshPreview.repoId, freshPreview.workflowId);
				if (existingNow && !warnedReplacement) {
					const cmpNow = existingReceiptMatches(existingNow, freshPreview, approvedAt);
					if (!cmpNow.matches && !cmpNow.expired) {
						throw new CliError(
							EXIT_CODE.REFUSED,
							"APPROVAL_DRIFT",
							"A different valid local receipt appeared during confirmation; re-run approve to review the replacement warning.",
						);
					}
				}
				receipt = trustStore.writeReceipt({
					version: 1,
					receiptId: randomUUID(),
					repoId: freshPreview.repoId,
					commitSha: freshPreview.commitSha,
					workflowId: freshPreview.workflowId,
					workflowSha256: freshPreview.manifest.workflowSha256,
					bundleSha256: freshPreview.manifest.bundleSha256,
					policySha256: freshPreview.policySha256,
					approvedBy: "human",
					approvedAt,
				});
			}

			const view: WorkflowApproveView = {
				ok: true,
				workflowId: freshPreview.workflowId,
				repoId: freshPreview.repoId,
				commitSha: freshPreview.commitSha,
				workflowSha256: freshPreview.manifest.workflowSha256,
				bundleSha256: freshPreview.manifest.bundleSha256,
				policySha256: freshPreview.policySha256,
				approvedSpecs,
				receiptId: receipt.receiptId,
				receiptDigest: receipt.digest,
				receiptReused,
				approvedAt: receipt.approvedAt,
				...(receipt.expiresAt !== undefined ? { expiresAt: receipt.expiresAt } : {}),
				receiptsDir: manager.paths.receiptsDir,
			};
			return {
				exitCode: EXIT_CODE.OK,
				json: view,
				ascii: renderWorkflowApproveAscii(view),
			};
		}

		if (cmd.action === "run" || cmd.action === "resume") {
			const flowId = cmd.action === "run" ? cmd.flowId ?? randomUUID() : cmd.flowId;
			const installSignals = deps.installSignals !== false;
			const signalTarget: SignalTarget = deps.signalTarget ?? process;
			let interruptedSignal: "SIGINT" | "SIGTERM" | undefined;
			let cancelPromise: Promise<unknown> | undefined;

			const triggerSignalCancel = (sig: "SIGINT" | "SIGTERM"): void => {
				if (interruptedSignal) return;
				interruptedSignal = sig;
				cancelPromise = manager
					.cancel({
						flowId,
						reason: sig === "SIGINT" ? "operator_cancelled" : "shutdown",
						requestedBy: `${requestedBy}:${sig}`,
					})
					.catch(() => undefined);
			};
			const onSigInt = (): void => triggerSignalCancel("SIGINT");
			const onSigTerm = (): void => triggerSignalCancel("SIGTERM");

			if (installSignals) {
				signalTarget.on("SIGINT", onSigInt);
				signalTarget.on("SIGTERM", onSigTerm);
			}
			try {
				const res =
					cmd.action === "run"
						? await manager.run({
								flowId,
								workflowId: cmd.workflowId,
								rev: cmd.rev,
								inputFiles: cmd.inputFiles,
								expectedBundleSha256: cmd.expectedBundleSha256,
								expectedPolicySha256: cmd.expectedPolicySha256,
								maxConcurrency: cmd.maxConcurrency,
						  })
						: await manager.resume({
								flowId,
								workflowId: cmd.workflowId,
								rev: cmd.rev,
								inputFiles: cmd.inputFiles,
								expectedBundleSha256: cmd.expectedBundleSha256,
								expectedPolicySha256: cmd.expectedPolicySha256,
								maxConcurrency: cmd.maxConcurrency,
						  });
				if (cancelPromise) await cancelPromise;
				const exitCode = mapRunStatusToExitCode(res.status, interruptedSignal);
				const view = runResultToView(res, exitCode);
				return {
					exitCode,
					json: view,
					ascii: renderWorkflowRunAscii(view),
				};
			} catch (err) {
				if (cancelPromise) await cancelPromise;
				if (interruptedSignal) {
					const exitCode = interruptedSignal === "SIGINT" ? EXIT_CODE.SIGINT : EXIT_CODE.SIGTERM;
					throw new CliError(exitCode, interruptedSignal, `Interrupted by ${interruptedSignal} during workflow ${cmd.action}.`);
				}
				throw err;
			} finally {
				if (installSignals) {
					signalTarget.off("SIGINT", onSigInt);
					signalTarget.off("SIGTERM", onSigTerm);
				}
			}
		}

		if (cmd.action === "status") {
			if (cmd.flowId !== undefined) {
				const st = await manager.status(cmd.flowId);
				if (!st) {
					throw new CliError(EXIT_CODE.NOT_FOUND, "FLOW_NOT_FOUND", `No workflow flow found for '${cmd.flowId}'.`);
				}
				const view = statusToView(st);
				return {
					exitCode: EXIT_CODE.OK,
					json: view,
					ascii: renderWorkflowStatusAscii(view),
				};
			}
			const statuses = await manager.listFlows();
			const views = statuses.map(statusToView);
			return {
				exitCode: EXIT_CODE.OK,
				json: { repoId: manager.repoId, repoRoot, flows: views },
				ascii: renderWorkflowStatusListAscii(views),
			};
		}

		if (cmd.action === "cancel") {
			const res = await manager.cancel({
				flowId: cmd.flowId,
				reason: cmd.reason ?? "operator_cancelled",
				requestedBy,
			});
			if (!res.ok) {
				const exitCode = res.code === "flow_not_found" ? EXIT_CODE.NOT_FOUND : EXIT_CODE.REFUSED;
				throw new CliError(exitCode, res.code.toUpperCase(), res.message);
			}
			const view: WorkflowCancelView = {
				ok: true,
				flowId: res.flowId,
				repoId: res.repoId,
				alreadyCancelled: res.alreadyCancelled,
				activeOwnerDetected: res.activeOwnerDetected,
				cancelled: res.cancellation.cancelled,
				...(res.cancellation.reason !== undefined ? { reason: res.cancellation.reason } : {}),
				...(res.cancellation.requestedAt !== undefined ? { requestedAt: res.cancellation.requestedAt } : {}),
				...(res.cancellation.requestedBy !== undefined ? { requestedBy: res.cancellation.requestedBy } : {}),
			};
			return {
				exitCode: EXIT_CODE.OK,
				json: view,
				ascii: renderWorkflowCancelAscii(view),
			};
		}

		// cmd.action === "reconcile"
		if (!prompt.isInteractive()) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"NON_INTERACTIVE",
				"Refused: 'workflow reconcile' requires an interactive terminal or Pi user UI. No agent or unattended reconciliation is allowed.",
			);
		}

		const statusBefore = await manager.status(cmd.flowId);
		if (!statusBefore) {
			throw new CliError(EXIT_CODE.NOT_FOUND, "FLOW_NOT_FOUND", `No workflow flow found for '${cmd.flowId}'.`);
		}
		const attemptsMap = statusBefore.checkpoint.workflowMeta?.attempts;
		const attemptBefore =
			attemptsMap && typeof attemptsMap === "object" && Object.hasOwn(attemptsMap, cmd.attemptId)
				? (attemptsMap[cmd.attemptId] as AttemptRecord)
				: undefined;
		if (!attemptBefore) {
			throw new CliError(
				EXIT_CODE.NOT_FOUND,
				"UNKNOWN_ATTEMPT",
				`Attempt '${cmd.attemptId}' not found in flow '${cmd.flowId}'.`,
			);
		}
		if (attemptBefore.identity.flowId !== cmd.flowId || attemptBefore.identity.nodeKey !== cmd.nodeKey) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"IDENTITY_MISMATCH",
				`Attempt '${cmd.attemptId}' does not match (${cmd.flowId}, ${cmd.nodeKey}).`,
			);
		}
		if (
			attemptBefore.status === "succeeded" ||
			attemptBefore.status === "rejected" ||
			attemptBefore.status === "reconciled"
		) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"INVALID_RECONCILIATION",
				`Attempt '${cmd.attemptId}' is already terminal (${attemptBefore.status}).`,
			);
		}

		const matchedLeasesBefore = statusBefore.retainedCapacity.leases
			.filter((l) => l.attemptId === cmd.attemptId || l.leaseId === attemptBefore.resourceLeaseId)
			.map((l) => ({
				leaseId: l.leaseId,
				resourceName: l.resourceName,
				slotIndex: l.slotIndex,
				capacity: l.capacity,
				attemptId: l.attemptId,
				ownerPid: l.ownerPid,
				ownerHost: l.ownerHost,
				...(l.spawnState !== undefined ? { spawnState: l.spawnState } : {}),
				...(l.childPid !== undefined ? { childPid: l.childPid } : {}),
				...(l.childPgid !== undefined ? { childPgid: l.childPgid } : {}),
				uncertain: l.uncertain,
				...(l.reason !== undefined ? { reason: l.reason } : {}),
				liveness: l.liveness,
				terminalAttempt: l.terminalAttempt,
			}));

		const confirmPhrase = `${cmd.flowId}/${cmd.nodeKey}/${cmd.attemptId}:${cmd.reconcileAction}`;
		const snapshotFingerprint = (st: WorkflowStatusResult, att: AttemptRecord): string => {
			const leases = st.retainedCapacity.leases
				.filter((l) => l.attemptId === cmd.attemptId || l.leaseId === att.resourceLeaseId)
				.map((l) => ({
					leaseId: l.leaseId,
					resourceName: l.resourceName,
					spawnState: l.spawnState ?? null,
					childPid: l.childPid ?? null,
					childPgid: l.childPgid ?? null,
					liveness: l.liveness,
					uncertain: l.uncertain,
				}))
				.sort((a, b) => a.leaseId.localeCompare(b.leaseId));
			return canonicalJson({
				flowId: st.flowId,
				nodeKey: att.identity.nodeKey,
				attemptId: att.identity.attemptId,
				status: att.status,
				spawnState: att.spawnState ?? null,
				pid: att.pid ?? null,
				pgid: att.pgid ?? null,
				effectUncertain: att.effectUncertain ?? false,
				leases,
			});
		};
		const initialRecFp = snapshotFingerprint(statusBefore, attemptBefore);

		prompt.display(
			renderWorkflowReconcilePromptAscii({
				flowId: cmd.flowId,
				workflowId: statusBefore.workflowId,
				effectiveStatus: statusBefore.effectiveStatus,
				recordedStatus: statusBefore.recordedStatus,
				ownershipState: statusBefore.ownership.state,
				nodeKey: cmd.nodeKey,
				attemptId: cmd.attemptId,
				attemptStatus: attemptBefore.status,
				spawnState: attemptBefore.spawnState,
				pid: attemptBefore.pid,
				pgid: attemptBefore.pgid,
				effectUncertain: attemptBefore.effectUncertain,
				errorCode: attemptBefore.errorCode,
				action: cmd.reconcileAction,
				note: cmd.note,
				matchedLeases: matchedLeasesBefore,
				confirmPhrase,
			}),
		);

		const answer = await prompt.ask("confirm> ");
		if (answer.cancelled) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"RECONCILE_CANCELLED",
				"Reconciliation cancelled; no state was changed.",
			);
		}
		if (answer.value.trim() !== confirmPhrase) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"CONFIRMATION_MISMATCH",
				"Confirmation text did not match the displayed flow/node/attempt/action; no state was changed.",
			);
		}

		// Re-read status to ensure target attempt and lease liveness did not drift during consent.
		const statusAfter = await manager.status(cmd.flowId);
		const afterMap = statusAfter?.checkpoint.workflowMeta?.attempts;
		const attemptAfter =
			afterMap && typeof afterMap === "object" && Object.hasOwn(afterMap, cmd.attemptId)
				? (afterMap[cmd.attemptId] as AttemptRecord)
				: undefined;
		if (!statusAfter || !attemptAfter || snapshotFingerprint(statusAfter, attemptAfter) !== initialRecFp) {
			throw new CliError(
				EXIT_CODE.REFUSED,
				"RECONCILE_DRIFT",
				"Flow attempt or lease state changed during confirmation; reconciliation refused with no changes.",
			);
		}

		const reconciled = await manager.reconcile({
			flowId: cmd.flowId,
			nodeKey: cmd.nodeKey,
			attemptId: cmd.attemptId,
			action: cmd.reconcileAction,
			by: "human",
			note: cmd.note,
		});
		const view: WorkflowReconcileView = {
			ok: true,
			flowId: cmd.flowId,
			nodeKey: cmd.nodeKey,
			attemptId: cmd.attemptId,
			action: cmd.reconcileAction,
			attemptStatus: reconciled.attempt.status,
			flowStatus: reconciled.checkpoint.status,
			reconciledLeaseIds: [...reconciled.reconciledLeaseIds],
			note: cmd.note,
		};
		return {
			exitCode: EXIT_CODE.OK,
			json: view,
			ascii: renderWorkflowReconcileAscii(view),
		};
	} catch (err) {
		throw mapWorkflowErrorToCliError(err);
	}
}
