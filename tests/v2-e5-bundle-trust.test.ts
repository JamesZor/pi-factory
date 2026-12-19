import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";

import { GitHybridStore } from "../extensions/pi-factory/v2/store/git-hybrid.ts";
import {
	canonicalJson,
	sha256Hex,
	type SubGraphSpec,
	type WorkflowSpec,
} from "../extensions/pi-factory/v2/types.ts";
import { specSha256 } from "../extensions/pi-factory/v2/graph/executor.ts";
import {
	BundleError,
	buildExecutionBundle,
	computeBundleSha256,
	createBundlePreviewBuilder,
	resolveRepoId,
	verifySnapshotDir,
} from "../extensions/pi-factory/v2/workflow/bundle.ts";
import {
	PolicyError,
	computePolicySha256,
	createAdapterResolver,
	createDefaultLocalPolicy,
	loadLocalPolicy,
	resolveAllowedRuntimes,
	resolveCommandExecutable,
	resolvePolicyPath,
	resolveResourceLimit,
	validateLocalPolicy,
} from "../extensions/pi-factory/v2/workflow/policy.ts";
import {
	FileTrustStore,
	TrustError,
	computeReceiptDigest,
	createTrustStore,
	resolveReceiptsDir,
	validateApprovalReceipt,
	verifyBundleAuthorization,
} from "../extensions/pi-factory/v2/workflow/trust.ts";
import type { ApprovalReceipt, ExecutionBundle, WorkflowLocalPolicy } from "../extensions/pi-factory/v2/workflow/contracts.ts";

const tempDirs: string[] = [];
after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix = "e5-02-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function gitRun(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
			GIT_TERMINAL_PROMPT: "0",
		},
	}).trim();
}

function initRepo(): string {
	const dir = makeTemp("e5-02-repo-");
	gitRun(dir, ["init", "-b", "main"]);
	return dir;
}

function writeRepoFile(repoDir: string, relPath: string, content: string | Buffer, mode?: number): string {
	const full = join(repoDir, relPath);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
	if (mode !== undefined) chmodSync(full, mode);
	return full;
}

function commitAll(repoDir: string, message = "commit"): string {
	gitRun(repoDir, ["add", "-A"]);
	gitRun(repoDir, ["commit", "-m", message]);
	return gitRun(repoDir, ["rev-parse", "HEAD"]);
}

/** Valid workflow with nested subgraph, command adapter, and agent adapter. */
function makeStandardProjectFiles() {
	const subgraph: SubGraphSpec = {
		version: 1,
		id: "smoke-sub",
		label: "Smoke Subgraph",
		inputs: { proposal: "x-proposal" },
		outputs: { verdict: "VerdictRef" },
		artifacts: {
			"x-proposal": { maxBytes: 4096, format: "json" },
		},
		adapters: {
			"smoke-cmd": {
				id: "smoke-cmd",
				kind: "command",
				script: "scripts/smoke.mjs",
				inputs: { proposal: "x-proposal" },
				outputs: { verdict: "VerdictRef" },
				resource: "verifier",
				timeoutMs: 10_000,
				maxOutputBytes: 4096,
				rejectExitCodes: [2],
				replayPolicy: "never",
			},
		},
		nodes: [
			{
				id: "verify",
				kind: "gate",
				via: "cmd",
				adapter: "smoke-cmd",
				inputs: { proposal: "x-proposal" },
				outputs: { verdict: "VerdictRef" },
			},
		],
		edges: [
			["$in.proposal", "verify.proposal"],
			["verify.verdict", "$out.verdict"],
		],
	};

	const workflow: WorkflowSpec = {
		version: 1,
		id: "research-flow",
		label: "Research Flow",
		isolation: "read_research",
		inputs: { spec: "SpecRef" },
		outputs: { verdict: "VerdictRef" },
		artifacts: {
			"x-proposal": { maxBytes: 4096, format: "json" },
		},
		adapters: {
			"propose-agent": {
				id: "propose-agent",
				kind: "agent",
				role: "proposer",
				prompt: "prompts/propose.md",
				inputs: { spec: "SpecRef" },
				outputs: { proposal: "x-proposal" },
				timeoutMs: 30_000,
				maxPromptBytes: 8192,
				maxOutputBytes: 4096,
				readOnly: true,
			},
		},
		nodes: [
			{
				id: "propose",
				kind: "agent",
				impl: "adapter",
				adapter: "propose-agent",
				readOnly: true,
				inputs: { spec: "SpecRef" },
				outputs: { proposal: "x-proposal" },
			},
			{
				id: "check",
				kind: "loop",
				over: "once",
				subgraph: "smoke-sub",
				inputs: { proposal: "x-proposal" },
				outputs: { verdict: "VerdictRef" },
			},
		],
		edges: [
			["$in.spec", "propose.spec"],
			["propose.proposal", "check.proposal"],
			["check.verdict", "$out.verdict"],
		],
	};

	const unusedSubgraph: SubGraphSpec = {
		version: 1,
		id: "unused-sub",
		label: "Unreachable",
		inputs: { spec: "SpecRef" },
		outputs: { verdict: "VerdictRef" },
		nodes: [
			{ id: "r", kind: "agent", impl: "recon", readOnly: true, inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } },
		],
		edges: [
			["$in.spec", "r.spec"],
			["r.verdict", "$out.verdict"],
		],
	};

	return { workflow, subgraph, unusedSubgraph };
}

function makeFakeBinary(dir: string, name: string, sentinelPath?: string): string {
	const binPath = join(dir, name);
	const body = sentinelPath
		? `#!/bin/sh\necho executed >> ${JSON.stringify(sentinelPath)}\nexit 0\n`
		: `#!/bin/sh\nexit 0\n`;
	writeFileSync(binPath, body, { mode: 0o700 });
	return binPath;
}

function makeStandardPolicy(binDir: string, sentinelPath?: string, extra: Parameters<typeof createDefaultLocalPolicy>[0] = {}): WorkflowLocalPolicy {
	const fakeAgentBin = makeFakeBinary(binDir, "fake-agent", sentinelPath);
	return createDefaultLocalPolicy({
		roles: {
			proposer: {
				role: "proposer",
				runner: "fake-runner",
				model: "mock-model-v1",
				binaryPath: fakeAgentBin,
				envAllowlist: ["SAFE_FLAG"],
			},
		},
		...extra,
	});
}

function setupStandardRepo(sentinelPath?: string) {
	const repoDir = initRepo();
	const stateDir = makeTemp("e5-02-state-");
	const binDir = makeTemp("e5-02-bin-");
	const { workflow, subgraph, unusedSubgraph } = makeStandardProjectFiles();

	writeRepoFile(repoDir, ".factory/workflows/research-flow.json", `${JSON.stringify(workflow, null, 2)}\n`);
	writeRepoFile(repoDir, ".factory/subgraphs/smoke-sub.json", `${JSON.stringify(subgraph, null, 2)}\n`);
	writeRepoFile(repoDir, ".factory/subgraphs/unused-sub.json", `${JSON.stringify(unusedSubgraph, null, 2)}\n`);
	const scriptBody = sentinelPath
		? `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinelPath)}, "ran");\n`
		: `export const ok = true;\n`;
	writeRepoFile(repoDir, "scripts/smoke.mjs", scriptBody, 0o755);
	writeRepoFile(repoDir, "prompts/propose.md", "# Propose\nReturn a concise proposal.\n", 0o644);
	writeRepoFile(repoDir, "data/rubric.json", '{"v":1}\n', 0o644);
	const commitSha = commitAll(repoDir, "initial workflow");
	const policy = makeStandardPolicy(binDir, sentinelPath);
	const snapshotsRoot = join(stateDir, "bundles");
	const receiptsDir = join(stateDir, "receipts");
	return { repoDir, stateDir, binDir, snapshotsRoot, receiptsDir, commitSha, policy, workflow, subgraph };
}

function initAndApproveAllSpecs(repoDir: string, bundle: ExecutionBundle): GitHybridStore {
	const store = new GitHybridStore(repoDir);
	store.init({ version: 1, preset: "git-hybrid", createdAt: "2026-12-19T00:00:00.000Z" });
	for (const spec of bundle.manifest.specs) {
		store.approveSpec(spec.id, spec.sha256);
	}
	return store;
}

function writeReceiptForBundle(trustStore: FileTrustStore, bundle: ExecutionBundle, overrides: Partial<Omit<ApprovalReceipt, "digest">> = {}): ApprovalReceipt {
	return trustStore.writeReceipt({
		version: 1,
		receiptId: "rcpt-1",
		repoId: bundle.manifest.repoId,
		commitSha: bundle.manifest.commitSha,
		workflowId: bundle.manifest.workflowId,
		workflowSha256: bundle.manifest.workflowSha256,
		bundleSha256: bundle.manifest.bundleSha256,
		policySha256: bundle.manifest.policySha256,
		approvedBy: "human",
		approvedAt: "2026-12-19T12:00:00.000Z",
		...overrides,
	});
}

function assertBundleErrorCode(err: unknown, expected: string): void {
	assert.ok(err instanceof BundleError, `expected BundleError(${expected}), got ${String(err)}`);
	assert.equal(err.code, expected);
}

describe("E5-02 trusted local policy (policy.ts)", () => {
	test("default policy is Node-only with conservative limits and valid hash", () => {
		const policy = createDefaultLocalPolicy();
		assert.equal(policy.version, 1);
		assert.equal(policy.allowNodeRuntime, true);
		assert.deepEqual(policy.runtimes, {});
		assert.deepEqual(policy.roles, {});
		assert.deepEqual(policy.resources, {});
		assert.equal(policy.limits.maxConcurrency, 1);
		assert.equal(policy.policySha256, computePolicySha256(policy));
		assert.deepEqual(resolveAllowedRuntimes(policy), []);
		assert.deepEqual(resolveResourceLimit("verifier", policy), { name: "verifier", capacity: 1 });
	});

	test("node runtime resolves by default; non-node requires explicit allowNonNode: true", () => {
		const binDir = makeTemp("e5-02-exec-");
		const repoDir = initRepo();
		const fakePy = makeFakeBinary(binDir, "python3");
		const defaultPolicy = createDefaultLocalPolicy();

		const nodeResolved = resolveCommandExecutable(undefined, "scripts/smoke.mjs", defaultPolicy, repoDir);
		assert.equal(nodeResolved.runtimeId, "node");
		assert.equal(nodeResolved.executablePath, process.execPath);

		assert.throws(
			() => resolveCommandExecutable("python3", "scripts/smoke.py", defaultPolicy, repoDir),
			(err: unknown) => err instanceof PolicyError && err.code === "runtime_forbidden",
		);
		assert.throws(
			() => resolveCommandExecutable("node", "scripts/smoke.sh", defaultPolicy, repoDir),
			(err: unknown) => err instanceof PolicyError && err.code === "runtime_extension_forbidden",
		);

		const unflagged = createDefaultLocalPolicy({
			runtimes: { python3: { id: "python3", executablePath: fakePy } },
		});
		assert.deepEqual(resolveAllowedRuntimes(unflagged), []);
		assert.throws(
			() => resolveCommandExecutable("python3", "scripts/smoke.py", unflagged, repoDir),
			(err: unknown) => err instanceof PolicyError && err.code === "runtime_forbidden",
		);

		const disabled = createDefaultLocalPolicy({
			runtimes: { python3: { id: "python3", executablePath: fakePy, allowNonNode: false } },
		});
		assert.deepEqual(resolveAllowedRuntimes(disabled), []);
		assert.throws(
			() => resolveCommandExecutable("python3", "scripts/smoke.py", disabled, repoDir),
			(err: unknown) => err instanceof PolicyError && err.code === "runtime_forbidden",
		);

		const optedIn = createDefaultLocalPolicy({
			runtimes: {
				python3: { id: "python3", executablePath: fakePy, allowNonNode: true, allowedExtensions: [".py"] },
			},
		});
		assert.deepEqual(resolveAllowedRuntimes(optedIn), ["python3"]);
		const pyResolved = resolveCommandExecutable("python3", "scripts/smoke.py", optedIn, repoDir);
		assert.equal(pyResolved.runtimeId, "python3");
		assert.equal(pyResolved.executablePath, fakePy);

		// Reject executable inside repository.
		const repoBin = makeFakeBinary(repoDir, "evil-py");
		const repoExecPolicy = createDefaultLocalPolicy({
			runtimes: { python3: { id: "python3", executablePath: repoBin, allowNonNode: true } },
		});
		assert.throws(
			() => resolveCommandExecutable("python3", "scripts/smoke.py", repoExecPolicy, repoDir),
			(err: unknown) => err instanceof PolicyError && err.code === "unsafe_path",
		);
	});

	test("validateLocalPolicy rejects malformed, tampered, or prototype-keyed policies", () => {
		const base = createDefaultLocalPolicy();
		assert.equal(validateLocalPolicy({ ...base, extra: true }).ok, false);
		assert.equal(validateLocalPolicy({ ...base, version: 2 }).ok, false);
		assert.equal(validateLocalPolicy({ ...base, policySha256: "0".repeat(64) }).ok, false);
		assert.equal(validateLocalPolicy({ ...base, resources: { verifier: 0 } }).ok, false);
		assert.equal(validateLocalPolicy({ ...base, resources: { verifier: 999 } }).ok, false);
		assert.equal(validateLocalPolicy({ ...base, limits: { ...base.limits, maxConcurrency: 999 } }).ok, false);
		assert.equal(
			validateLocalPolicy({ ...base, runtimes: { rel: { id: "rel", executablePath: "bin/node", allowNonNode: true } } }).ok,
			false,
		);
		const protoObj = JSON.parse('{"version":1,"allowNodeRuntime":true,"runtimes":{},"roles":{},"resources":{"__proto__":1},"limits":{"maxConcurrency":1,"maxTotalExpansions":64,"maxDepth":8,"maxArtifactBytes":1024,"maxPromptBytes":1024,"maxAdapterTimeoutMs":1000,"maxStdioBytes":1024}}');
		assert.equal(validateLocalPolicy(protoObj).ok, false);
	});

	test("loadLocalPolicy uses isolated state, rejects symlinks, world-writable files, and in-repo paths", () => {
		const repoDir = initRepo();
		const homeDir = makeTemp("e5-02-home-");
		const missing = loadLocalPolicy({ homeDir, env: {}, repoRoot: repoDir });
		assert.equal(missing.allowNodeRuntime, true);
		assert.deepEqual(missing.runtimes, {});

		const policyPath = resolvePolicyPath({ homeDir, env: {} });
		assert.equal(policyPath, join(homeDir, ".config", "pi-factory", "workflow-policy.json"));
		mkdirSync(dirname(policyPath), { recursive: true, mode: 0o700 });
		const saved = createDefaultLocalPolicy({ resources: { verifier: 2 } });
		writeFileSync(policyPath, JSON.stringify(saved), { mode: 0o600 });
		const loaded = loadLocalPolicy({ homeDir, env: {}, repoRoot: repoDir });
		assert.equal(loaded.resources.verifier, 2);
		assert.equal(loaded.policySha256, saved.policySha256);

		// Group/world-writable rejected.
		chmodSync(policyPath, 0o664);
		assert.throws(
			() => loadLocalPolicy({ policyPath, env: {}, repoRoot: repoDir }),
			(err: unknown) => err instanceof PolicyError && err.code === "unsafe_path",
		);
		chmodSync(policyPath, 0o600);

		// Symlink rejected.
		const linkPath = join(makeTemp("e5-02-link-"), "policy.json");
		symlinkSync(policyPath, linkPath);
		assert.throws(
			() => loadLocalPolicy({ policyPath: linkPath, env: {}, repoRoot: repoDir }),
			(err: unknown) => err instanceof PolicyError && err.code === "unsafe_path",
		);

		// Inside repo rejected.
		const inRepoPolicy = writeRepoFile(repoDir, ".factory/policy.json", JSON.stringify(saved), 0o600);
		assert.throws(
			() => loadLocalPolicy({ policyPath: inRepoPolicy, env: {}, repoRoot: repoDir }),
			(err: unknown) => err instanceof PolicyError && err.code === "unsafe_path",
		);
	});

	test("policy and receipt path resolution honors isolated env overrides and preserves precedence", () => {
		const repoDir = initRepo();
		const homeDir = makeTemp("e5-02-iso-home-");
		const altConfig = makeTemp("e5-02-xdg-config-");
		const altState = makeTemp("e5-02-xdg-state-");
		const explicitDir = makeTemp("e5-02-explicit-");
		const envStateDir = makeTemp("e5-02-env-state-");
		const injectedStateDir = makeTemp("e5-02-inj-state-");
		const envPolicy = join(explicitDir, "env-policy.json");
		const explicitPolicy = join(explicitDir, "explicit-policy.json");
		const envReceipts = join(explicitDir, "env-receipts");
		const explicitReceipts = join(explicitDir, "explicit-receipts");

		// Policy resolution precedence (never reads ambient process.env).
		assert.equal(resolvePolicyPath({ homeDir, env: {} }), join(homeDir, ".config", "pi-factory", "workflow-policy.json"));
		assert.equal(
			resolvePolicyPath({ homeDir, env: { XDG_CONFIG_HOME: "relative/config" } }),
			join(homeDir, ".config", "pi-factory", "workflow-policy.json"),
		);
		assert.equal(
			resolvePolicyPath({ homeDir, env: { XDG_CONFIG_HOME: altConfig } }),
			join(altConfig, "pi-factory", "workflow-policy.json"),
		);
		assert.equal(
			resolvePolicyPath({ homeDir, env: { XDG_CONFIG_HOME: altConfig, PI_FACTORY_WORKFLOW_POLICY_PATH: envPolicy } }),
			envPolicy,
		);
		assert.equal(
			resolvePolicyPath({
				homeDir,
				policyPath: explicitPolicy,
				env: { XDG_CONFIG_HOME: altConfig, PI_FACTORY_WORKFLOW_POLICY_PATH: envPolicy },
			}),
			explicitPolicy,
		);

		// Alternate XDG_CONFIG_HOME is loaded while ignoring homeDir policy; policyPath overrides env.
		const homePolicyPath = join(homeDir, ".config", "pi-factory", "workflow-policy.json");
		mkdirSync(dirname(homePolicyPath), { recursive: true, mode: 0o700 });
		writeFileSync(homePolicyPath, JSON.stringify(createDefaultLocalPolicy({ resources: { verifier: 1 } })), { mode: 0o600 });
		const xdgPolicyPath = join(altConfig, "pi-factory", "workflow-policy.json");
		mkdirSync(dirname(xdgPolicyPath), { recursive: true, mode: 0o700 });
		writeFileSync(xdgPolicyPath, JSON.stringify(createDefaultLocalPolicy({ resources: { verifier: 3 } })), { mode: 0o600 });
		writeFileSync(explicitPolicy, JSON.stringify(createDefaultLocalPolicy({ resources: { verifier: 5 } })), { mode: 0o600 });
		assert.equal(loadLocalPolicy({ homeDir, env: {}, repoRoot: repoDir }).resources.verifier, 1);
		assert.equal(loadLocalPolicy({ homeDir, env: { XDG_CONFIG_HOME: altConfig }, repoRoot: repoDir }).resources.verifier, 3);
		assert.equal(
			loadLocalPolicy({
				homeDir,
				policyPath: explicitPolicy,
				env: { XDG_CONFIG_HOME: altConfig, PI_FACTORY_WORKFLOW_POLICY_PATH: envPolicy },
				repoRoot: repoDir,
			}).resources.verifier,
			5,
		);

		// Receipt resolution precedence (never reads ambient process.env).
		assert.equal(resolveReceiptsDir({ homeDir, env: {} }), join(homeDir, ".local", "state", "pi-factory", "workflow-receipts"));
		assert.equal(
			resolveReceiptsDir({ homeDir, env: { XDG_STATE_HOME: "relative/state" } }),
			join(homeDir, ".local", "state", "pi-factory", "workflow-receipts"),
		);
		assert.equal(
			resolveReceiptsDir({ homeDir, env: { XDG_STATE_HOME: altState } }),
			join(altState, "pi-factory", "workflow-receipts"),
		);
		assert.equal(
			resolveReceiptsDir({ homeDir, env: { XDG_STATE_HOME: altState, PI_FACTORY_WORKFLOW_STATE_DIR: envStateDir } }),
			join(envStateDir, "receipts"),
		);
		assert.equal(
			resolveReceiptsDir({
				homeDir,
				stateDir: injectedStateDir,
				env: { XDG_STATE_HOME: altState, PI_FACTORY_WORKFLOW_STATE_DIR: envStateDir },
			}),
			join(injectedStateDir, "receipts"),
		);
		assert.equal(
			resolveReceiptsDir({
				homeDir,
				stateDir: injectedStateDir,
				env: {
					XDG_STATE_HOME: altState,
					PI_FACTORY_WORKFLOW_STATE_DIR: envStateDir,
					PI_FACTORY_WORKFLOW_RECEIPTS_DIR: envReceipts,
				},
			}),
			envReceipts,
		);
		assert.equal(
			resolveReceiptsDir({
				homeDir,
				stateDir: injectedStateDir,
				receiptsDir: explicitReceipts,
				env: {
					XDG_STATE_HOME: altState,
					PI_FACTORY_WORKFLOW_STATE_DIR: envStateDir,
					PI_FACTORY_WORKFLOW_RECEIPTS_DIR: envReceipts,
				},
			}),
			explicitReceipts,
		);
	});

	test("createAdapterResolver enforces trusted limits, policy match, and role config", async () => {
		const { repoDir, snapshotsRoot, policy } = setupStandardRepo();
		const bundle = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		const resolver = createAdapterResolver(policy, repoDir);
		const smokeSpec = bundle.subgraphs.get("smoke-sub")!.adapters!["smoke-cmd"];
		const resolvedSmoke = resolver.resolve(smokeSpec, bundle);
		assert.equal(resolvedSmoke.kind, "command");
		assert.equal(resolvedSmoke.executablePath, process.execPath);
		assert.deepEqual(resolvedSmoke.resource, { name: "verifier", capacity: 1 });

		const otherPolicy = createDefaultLocalPolicy({ resources: { verifier: 3 }, roles: policy.roles });
		const otherResolver = createAdapterResolver(otherPolicy, repoDir);
		assert.throws(
			() => otherResolver.resolve(smokeSpec, bundle),
			(err: unknown) => err instanceof PolicyError && err.code === "policy_drift",
		);
	});
});

describe("E5-02 committed bundle preview and private snapshots (bundle.ts)", () => {
	test("builds reproducible preview manifest & private snapshot without executing adapters", async () => {
		const sentinelDir = makeTemp("e5-02-sentinel-");
		const sentinelPath = join(sentinelDir, "should-not-exist");
		const { repoDir, snapshotsRoot, commitSha, policy } = setupStandardRepo(sentinelPath);

		const builder = createBundlePreviewBuilder({ snapshotsRoot });
		const bundle1 = await builder.buildPreview({ repoRoot: repoDir, workflowId: "research-flow", policy });
		const bundle2 = await buildExecutionBundle({
			repoRoot: repoDir,
			workflowId: "research-flow",
			policy,
			snapshotsRoot,
			declaredFiles: ["data/rubric.json"],
		});
		const bundle1Again = await builder.buildPreview({ repoRoot: repoDir, workflowId: "research-flow", policy });

		// Identical inputs yield identical manifest and hash.
		assert.equal(bundle1.manifest.bundleSha256, bundle1Again.manifest.bundleSha256);
		assert.equal(canonicalJson(bundle1.manifest), canonicalJson(bundle1Again.manifest));
		assert.equal(bundle1.manifest.bundleSha256, computeBundleSha256(bundle1.manifest));
		assert.equal(bundle1.manifest.commitSha, commitSha);
		assert.equal(bundle1.manifest.repoId, resolveRepoId(repoDir));
		assert.equal(bundle1.manifest.isolation, "read_research");

		// Only reachable specs are included (unused-sub is excluded).
		assert.deepEqual(
			bundle1.manifest.specs.map((s) => `${s.kind}:${s.id}`),
			["subgraph:smoke-sub", "workflow:research-flow"],
		);
		assert.equal(bundle1.subgraphs.has("unused-sub"), false);

		// Modes, effective programs, roles, resources and limits captured.
		const scriptEntry = bundle1.manifest.files.find((f) => f.relPath === "scripts/smoke.mjs");
		assert.ok(scriptEntry);
		assert.equal(scriptEntry.role, "script");
		assert.equal(scriptEntry.mode, 0o100755);

		const promptEntry = bundle1.manifest.files.find((f) => f.relPath === "prompts/propose.md");
		assert.ok(promptEntry);
		assert.equal(promptEntry.role, "prompt");
		assert.equal(promptEntry.mode, 0o100644);

		const smokeAdapter = bundle1.manifest.adapters.find((a) => a.id === "smoke-cmd");
		assert.ok(smokeAdapter);
		assert.equal(smokeAdapter.executableOrRole, process.execPath);
		assert.equal(smokeAdapter.resource, "verifier");
		assert.equal(smokeAdapter.capacity, 1);

		const agentAdapter = bundle1.manifest.adapters.find((a) => a.id === "propose-agent");
		assert.ok(agentAdapter);
		assert.equal(agentAdapter.executableOrRole, "proposer");

		// Declared data file included when requested.
		const dataEntry = bundle2.manifest.files.find((f) => f.relPath === "data/rubric.json");
		assert.ok(dataEntry);
		assert.equal(dataEntry.role, "data");
		assert.notEqual(bundle1.manifest.bundleSha256, bundle2.manifest.bundleSha256);

		// Private snapshot permissions: owner-only.
		assert.equal(lstatSync(bundle1.snapshotDir).mode & 0o777, 0o700);
		assert.equal(lstatSync(join(bundle1.snapshotDir, "scripts/smoke.mjs")).mode & 0o777, 0o700);
		assert.equal(lstatSync(join(bundle1.snapshotDir, "prompts/propose.md")).mode & 0o777, 0o600);

		// No child adapter or fake binary ran during preview.
		assert.equal(existsSync(sentinelPath), false);
		assert.deepEqual(bundle1.verifyIntact(), { ok: true });

		// Post-preview checkout edits do NOT affect private snapshot bytes.
		const committedScriptBytes = readFileSync(join(bundle1.snapshotDir, "scripts/smoke.mjs"));
		writeRepoFile(repoDir, "scripts/smoke.mjs", "console.log('MUTATED IN CHECKOUT');\n");
		rmSync(join(repoDir, "prompts/propose.md"));
		assert.deepEqual(bundle1.verifyIntact(), { ok: true });
		assert.deepEqual(readFileSync(join(bundle1.snapshotDir, "scripts/smoke.mjs")), committedScriptBytes);
	});

	test("detects snapshot tampering, extra files, symlinks, and bad permissions", async () => {
		const { repoDir, snapshotsRoot, policy } = setupStandardRepo();
		const bundle = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });

		// Inject extra file.
		const extraPath = join(bundle.snapshotDir, "scripts/injected.mjs");
		writeFileSync(extraPath, "// evil\n", { mode: 0o600 });
		assert.equal(bundle.verifyIntact().ok, false);
		rmSync(extraPath);
		assert.equal(bundle.verifyIntact().ok, true);

		// Clear exec bit on script.
		const scriptPath = join(bundle.snapshotDir, "scripts/smoke.mjs");
		chmodSync(scriptPath, 0o600);
		assert.equal(bundle.verifyIntact().ok, false);
		chmodSync(scriptPath, 0o700);
		assert.equal(bundle.verifyIntact().ok, true);

		// Widen permissions to group-readable.
		chmodSync(scriptPath, 0o740);
		assert.equal(bundle.verifyIntact().ok, false);
		chmodSync(scriptPath, 0o700);
		assert.equal(bundle.verifyIntact().ok, true);

		// Swap snapshot file with symlink.
		const outsideScript = join(makeTemp("e5-02-outsidescript-"), "smoke.mjs");
		const origBytes = readFileSync(scriptPath);
		writeFileSync(outsideScript, origBytes, { mode: 0o700 });
		rmSync(scriptPath);
		symlinkSync(outsideScript, scriptPath);
		const symCheck = bundle.verifyIntact();
		assert.equal(symCheck.ok, false);
		assert.equal(symCheck.code, "symlink");
		rmSync(scriptPath);
		writeFileSync(scriptPath, origBytes, { mode: 0o700 });
		assert.equal(bundle.verifyIntact().ok, true);

		// Mutate snapshot bytes -> both verifyIntact and re-preview fail closed.
		writeFileSync(scriptPath, "// tampered\n", { mode: 0o700 });
		assert.equal(bundle.verifyIntact().ok, false);
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "bundle_tampered") === undefined,
		);
	});

	test("verifySnapshotDir rejects oversized sparse file before allocation and invalid declared byte counts", async () => {
		const { repoDir, snapshotsRoot, policy } = setupStandardRepo();
		const bundle = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		const scriptPath = join(bundle.snapshotDir, "scripts/smoke.mjs");
		const origBytes = readFileSync(scriptPath);
		const scriptEntry = bundle.manifest.files.find((f) => f.relPath === "scripts/smoke.mjs")!;
		assert.ok(scriptEntry.bytes > 2);

		// 3 GiB sparse file (0 disk blocks) must fail immediately on stat size mismatch
		// without allocating or calling readFileSync (which throws ERR_FS_FILE_TOO_LARGE > 2 GiB).
		const hugeSize = 3 * 1024 * 1024 * 1024;
		truncateSync(scriptPath, hugeSize);
		const hugeRes = verifySnapshotDir(bundle.snapshotDir, bundle.manifest, snapshotsRoot);
		assert.equal(hugeRes.ok, false);
		assert.equal(hugeRes.code, "bundle_tampered");
		assert.match(hugeRes.message, /size mismatch/);
		assert.match(hugeRes.message, new RegExp(String(hugeSize)));

		// Shorter truncated file also fails on stat size mismatch.
		truncateSync(scriptPath, 1);
		const shortRes = verifySnapshotDir(bundle.snapshotDir, bundle.manifest, snapshotsRoot);
		assert.equal(shortRes.ok, false);
		assert.equal(shortRes.code, "bundle_tampered");
		assert.match(shortRes.message, /size mismatch/);

		// Same-size modified content fails sha256 check.
		const sameSizeMutated = Buffer.from(origBytes);
		sameSizeMutated[0] = sameSizeMutated[0] === 0x58 ? 0x59 : 0x58;
		writeFileSync(scriptPath, sameSizeMutated, { mode: 0o700 });
		const hashRes = verifySnapshotDir(bundle.snapshotDir, bundle.manifest, snapshotsRoot);
		assert.equal(hashRes.ok, false);
		assert.equal(hashRes.code, "bundle_tampered");
		assert.match(hashRes.message, /sha256 mismatch/);

		// Restore original bytes -> passes again.
		writeFileSync(scriptPath, origBytes, { mode: 0o700 });
		assert.deepEqual(verifySnapshotDir(bundle.snapshotDir, bundle.manifest, snapshotsRoot), { ok: true });

		// Invalid negative / fractional declared byte counts fail closed.
		const badManifest = {
			...bundle.manifest,
			files: bundle.manifest.files.map((f) => (f.relPath === "scripts/smoke.mjs" ? { ...f, bytes: -1 } : f)),
		};
		const badBytesRes = verifySnapshotDir(bundle.snapshotDir, badManifest, snapshotsRoot);
		assert.equal(badBytesRes.ok, false);
		assert.equal(badBytesRes.code, "bundle_tampered");
	});

	test("shared prompt referenced by adapters with different maxPromptBytes fails regardless of order", async () => {
		const repoDir = initRepo();
		const stateDir = makeTemp("e5-02-shared-state-");
		const binDir = makeTemp("e5-02-shared-bin-");
		const snapshotsRoot = join(stateDir, "bundles");
		const policy = makeStandardPolicy(binDir);
		const sharedPrompt = "prompts/shared.md";
		writeRepoFile(repoDir, sharedPrompt, `# Shared prompt\n${"x".repeat(240)}\n`, 0o644);

		const makeSharedWorkflow = (id: string, firstId: string, firstMax: number, secondId: string, secondMax: number): WorkflowSpec => ({
			version: 1,
			id,
			label: id,
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			artifacts: { "x-proposal": { maxBytes: 4096, format: "json" } },
			adapters: {
				[firstId]: {
					id: firstId,
					kind: "agent",
					role: "proposer",
					prompt: sharedPrompt,
					inputs: { spec: "SpecRef" },
					outputs: { proposal: "x-proposal" },
					timeoutMs: 30_000,
					maxPromptBytes: firstMax,
					maxOutputBytes: 4096,
					readOnly: true,
				},
				[secondId]: {
					id: secondId,
					kind: "agent",
					role: "proposer",
					prompt: sharedPrompt,
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 30_000,
					maxPromptBytes: secondMax,
					maxOutputBytes: 4096,
					readOnly: true,
				},
			},
			nodes: [
				{
					id: "n1",
					kind: "agent",
					impl: "adapter",
					adapter: firstId,
					readOnly: true,
					inputs: { spec: "SpecRef" },
					outputs: { proposal: "x-proposal" },
				},
				{
					id: "n2",
					kind: "agent",
					impl: "adapter",
					adapter: secondId,
					readOnly: true,
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
				},
			],
			edges: [
				["$in.spec", "n1.spec"],
				["$in.spec", "n2.spec"],
				["n2.verdict", "$out.verdict"],
			],
		});

		writeRepoFile(
			repoDir,
			".factory/workflows/shared-loose-first.json",
			JSON.stringify(makeSharedWorkflow("shared-loose-first", "a-loose", 4096, "b-strict", 100)),
		);
		writeRepoFile(
			repoDir,
			".factory/workflows/shared-strict-first.json",
			JSON.stringify(makeSharedWorkflow("shared-strict-first", "a-strict", 100, "b-loose", 4096)),
		);
		commitAll(repoDir, "shared prompt workflows");

		// Strict second adapter hits recordFile cache and must still fail with size_exceeded.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "shared-loose-first", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "size_exceeded") === undefined,
		);
		// Strict first adapter also fails with size_exceeded.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "shared-strict-first", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "size_exceeded") === undefined,
		);
	});

	test("rejects dirty referenced paths (unstaged, staged, nested spec, rename, mode) while allowing unreferenced dirty files", async () => {
		const { repoDir, snapshotsRoot, policy } = setupStandardRepo();

		// Unreferenced dirty file is allowed.
		writeRepoFile(repoDir, "README.md", "dirty but unreferenced\n");
		const okBundle = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		assert.equal(okBundle.manifest.workflowId, "research-flow");

		// Unstaged script modification rejected.
		writeRepoFile(repoDir, "scripts/smoke.mjs", "// dirty\n", 0o755);
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "dirty_input") === undefined,
		);
		gitRun(repoDir, ["checkout", "--", "scripts/smoke.mjs"]);

		// Staged prompt modification rejected.
		writeRepoFile(repoDir, "prompts/propose.md", "# dirty staged\n");
		gitRun(repoDir, ["add", "prompts/propose.md"]);
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "dirty_input") === undefined,
		);
		gitRun(repoDir, ["reset", "HEAD", "--", "prompts/propose.md"]);
		gitRun(repoDir, ["checkout", "--", "prompts/propose.md"]);

		// Dirty nested subgraph rejected.
		writeRepoFile(repoDir, ".factory/subgraphs/smoke-sub.json", "{}\n");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "dirty_input") === undefined,
		);
		gitRun(repoDir, ["checkout", "--", ".factory/subgraphs/smoke-sub.json"]);

		// Mode change on referenced script rejected.
		chmodSync(join(repoDir, "scripts/smoke.mjs"), 0o644);
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "dirty_input") === undefined,
		);
		chmodSync(join(repoDir, "scripts/smoke.mjs"), 0o755);

		// Staged rename of referenced prompt rejected.
		gitRun(repoDir, ["mv", "prompts/propose.md", "prompts/moved.md"]);
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "dirty_input") === undefined,
		);
	});

	test("rejects traversal, symlinks (file and parent dir), submodules, and snapshots inside repo", async () => {
		const { repoDir, snapshotsRoot, policy, workflow, subgraph } = setupStandardRepo();

		// snapshotsRoot inside repo rejected.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot: join(repoDir, ".factory/bundles") }),
			(err: unknown) => assertBundleErrorCode(err, "unsafe_path") === undefined,
		);

		// Path traversal in script rejected.
		const badWf: WorkflowSpec = {
			...workflow,
			id: "traversal-wf",
			adapters: {
				bad: {
					id: "bad",
					kind: "command",
					script: "../escape.mjs",
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 1000,
					maxOutputBytes: 1024,
				},
			},
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "bad", inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } }],
			edges: [["$in.spec", "g.spec"], ["g.verdict", "$out.verdict"]],
		};
		writeRepoFile(repoDir, ".factory/workflows/traversal-wf.json", JSON.stringify(badWf));
		commitAll(repoDir, "traversal");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "traversal-wf", policy, snapshotsRoot }),
			(err: unknown) => err instanceof BundleError,
		);

		// Committed symlink script rejected.
		const symlinkRepo = initRepo();
		const linkWf: WorkflowSpec = {
			version: 1,
			id: "link-wf",
			label: "link",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			adapters: {
				cmd: {
					id: "cmd",
					kind: "command",
					script: "scripts/link.mjs",
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 1000,
					maxOutputBytes: 1024,
				},
			},
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "cmd", inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } }],
			edges: [["$in.spec", "g.spec"], ["g.verdict", "$out.verdict"]],
		};
		writeRepoFile(symlinkRepo, ".factory/workflows/link-wf.json", JSON.stringify(linkWf));
		writeRepoFile(symlinkRepo, "scripts/real.mjs", "export {};\n");
		symlinkSync("real.mjs", join(symlinkRepo, "scripts/link.mjs"));
		commitAll(symlinkRepo, "symlink script");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: symlinkRepo, workflowId: "link-wf", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "symlink") === undefined,
		);

		// Committed symlink parent directory rejected.
		const symDirRepo = initRepo();
		writeRepoFile(symDirRepo, ".factory/workflows/link-wf.json", JSON.stringify(linkWf));
		writeRepoFile(symDirRepo, "real-scripts/link.mjs", "export {};\n");
		symlinkSync("real-scripts", join(symDirRepo, "scripts"));
		commitAll(symDirRepo, "symlink dir");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: symDirRepo, workflowId: "link-wf", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "symlink") === undefined,
		);

		// Committed submodule/gitlink (mode 160000) rejected.
		const subRepo = initRepo();
		const fakeSubCommit = "1".repeat(40);
		const subWf: WorkflowSpec = {
			...linkWf,
			id: "submod-wf",
			adapters: {
				cmd: {
					...(linkWf.adapters!.cmd as Extract<NonNullable<WorkflowSpec["adapters"]>[string], { kind: "command" }>),
					script: "vendor/sub/run.mjs",
				},
			},
		};
		writeRepoFile(subRepo, ".factory/workflows/submod-wf.json", JSON.stringify(subWf));
		gitRun(subRepo, ["add", ".factory/workflows/submod-wf.json"]);
		gitRun(subRepo, ["update-index", "--add", "--cacheinfo", `160000,${fakeSubCommit},vendor/sub`]);
		gitRun(subRepo, ["commit", "-m", "add gitlink"]);
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: subRepo, workflowId: "submod-wf", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "submodule") === undefined,
		);

		// Explicit declaredFiles traversal also rejected.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot, declaredFiles: ["../secret.txt"] }),
			(err: unknown) => assertBundleErrorCode(err, "unsafe_path") === undefined,
		);
		void subgraph;
	});

	test("rejects shadowing (built-ins, mismatched spec id, conflicting adapter, case collision) and branch_build isolation", async () => {
		const { repoDir, snapshotsRoot, policy, workflow, subgraph } = setupStandardRepo();

		// Shadowing built-in workflow id "research".
		const shadowBuiltinWf: WorkflowSpec = { ...workflow, id: "research" };
		writeRepoFile(repoDir, ".factory/workflows/research.json", JSON.stringify(shadowBuiltinWf));
		commitAll(repoDir, "shadow builtin wf");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "shadowing") === undefined,
		);

		// Shadowing built-in subgraph id "ticket-build".
		const shadowSub: SubGraphSpec = { ...subgraph, id: "ticket-build" };
		const refShadowWf: WorkflowSpec = {
			...workflow,
			id: "ref-builtin-sub",
			nodes: [
				workflow.nodes[0],
				{ id: "check", kind: "loop", over: "once", subgraph: "ticket-build", inputs: { proposal: "x-proposal" }, outputs: { verdict: "VerdictRef" } },
			],
		};
		writeRepoFile(repoDir, ".factory/subgraphs/ticket-build.json", JSON.stringify(shadowSub));
		writeRepoFile(repoDir, ".factory/workflows/ref-builtin-sub.json", JSON.stringify(refShadowWf));
		commitAll(repoDir, "shadow builtin sub");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "ref-builtin-sub", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "shadowing") === undefined,
		);

		// Mismatched spec id vs filename.
		writeRepoFile(repoDir, ".factory/workflows/alias-name.json", JSON.stringify({ ...workflow, id: "other-id" }));
		commitAll(repoDir, "mismatched id");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "alias-name", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "shadowing") === undefined,
		);

		// Conflicting adapter declaration between workflow and subgraph.
		const conflictWf: WorkflowSpec = {
			...workflow,
			id: "conflict-wf",
			adapters: {
				...workflow.adapters,
				"smoke-cmd": {
					...(subgraph.adapters!["smoke-cmd"] as Extract<NonNullable<SubGraphSpec["adapters"]>[string], { kind: "command" }>),
					timeoutMs: 99_999,
				},
			},
		};
		writeRepoFile(repoDir, ".factory/workflows/conflict-wf.json", JSON.stringify(conflictWf));
		commitAll(repoDir, "conflicting adapter");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "conflict-wf", policy, snapshotsRoot }),
			(err: unknown) => err instanceof BundleError && err.code === "ambiguous_adapter",
		);

		// branch_build workflow rejected for project-local bundle.
		const branchWf: WorkflowSpec = {
			version: 1,
			id: "branch-wf",
			label: "branch",
			isolation: "branch_build",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			nodes: [{ id: "r", kind: "agent", impl: "recon", readOnly: true, inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } }],
			edges: [["$in.spec", "r.spec"], ["r.verdict", "$out.verdict"]],
		};
		writeRepoFile(repoDir, ".factory/workflows/branch-wf.json", JSON.stringify(branchWf));
		commitAll(repoDir, "branch build wf");
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "branch-wf", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "isolation_violation") === undefined,
		);

		// Case-insensitive path collision inside Git tree (works even on case-insensitive FS via update-index).
		const caseRepo = initRepo();
		const caseWf: WorkflowSpec = {
			version: 1,
			id: "case-wf",
			label: "case",
			isolation: "read_research",
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			adapters: {
				cmd: {
					id: "cmd",
					kind: "command",
					script: "scripts/run.mjs",
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 1000,
					maxOutputBytes: 1024,
				},
			},
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "cmd", inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } }],
			edges: [["$in.spec", "g.spec"], ["g.verdict", "$out.verdict"]],
		};
		writeRepoFile(caseRepo, ".factory/workflows/case-wf.json", JSON.stringify(caseWf));
		writeRepoFile(caseRepo, "scripts/run.mjs", "export {};\n");
		gitRun(caseRepo, ["add", "-A"]);
		const lowerBlob = gitRun(caseRepo, ["rev-parse", ":scripts/run.mjs"]);
		gitRun(caseRepo, ["update-index", "--add", "--cacheinfo", `100644,${lowerBlob},scripts/Run.mjs`]);
		gitRun(caseRepo, ["commit", "-m", "case collision"]);
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: caseRepo, workflowId: "case-wf", policy, snapshotsRoot }),
			(err: unknown) => assertBundleErrorCode(err, "shadowing") === undefined,
		);
	});

	test("enforces Node-only default, role requirement, and trusted concurrency/resource caps", async () => {
		const repoDir = initRepo();
		const stateDir = makeTemp("e5-02-state-");
		const binDir = makeTemp("e5-02-bin-");
		const snapshotsRoot = join(stateDir, "bundles");
		const fakePy = makeFakeBinary(binDir, "python3");

		const pyWf: WorkflowSpec = {
			version: 1,
			id: "py-wf",
			label: "py",
			isolation: "read_research",
			maxConcurrency: 2,
			inputs: { spec: "SpecRef" },
			outputs: { verdict: "VerdictRef" },
			adapters: {
				py: {
					id: "py",
					kind: "command",
					script: "scripts/check.py",
					runtime: "python3",
					resource: "gpu",
					inputs: { spec: "SpecRef" },
					outputs: { verdict: "VerdictRef" },
					timeoutMs: 5000,
					maxOutputBytes: 4096,
				},
			},
			nodes: [{ id: "g", kind: "gate", via: "cmd", adapter: "py", inputs: { spec: "SpecRef" }, outputs: { verdict: "VerdictRef" } }],
			edges: [["$in.spec", "g.spec"], ["g.verdict", "$out.verdict"]],
		};
		writeRepoFile(repoDir, ".factory/workflows/py-wf.json", JSON.stringify(pyWf));
		writeRepoFile(repoDir, "scripts/check.py", "print('ok')\n");
		commitAll(repoDir, "python workflow");

		// Default policy rejects python3 AND maxConcurrency: 2.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "py-wf", policy: createDefaultLocalPolicy(), snapshotsRoot }),
			(err: unknown) => err instanceof BundleError,
		);

		// Trusted policy with python3 allowNonNode + maxConcurrency 2 + gpu capacity 3 succeeds.
		const trustedPolicy = createDefaultLocalPolicy({
			runtimes: { python3: { id: "python3", executablePath: fakePy, allowNonNode: true, allowedExtensions: [".py"] } },
			resources: { gpu: 3 },
			limits: { maxConcurrency: 2 },
		});
		const bundle = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "py-wf", policy: trustedPolicy, snapshotsRoot });
		assert.equal(bundle.manifest.effectiveLimits.maxConcurrency, 2);
		assert.equal(bundle.manifest.adapters[0].executableOrRole, fakePy);
		assert.equal(bundle.manifest.adapters[0].capacity, 3);

		// Unconfigured role rejected.
		const { repoDir: stdRepo, snapshotsRoot: stdSnaps } = setupStandardRepo();
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: stdRepo, workflowId: "research-flow", policy: createDefaultLocalPolicy(), snapshotsRoot: stdSnaps }),
			(err: unknown) => assertBundleErrorCode(err, "role_unconfigured") === undefined,
		);
	});

	test("historical commit preview and linked worktree share repoId and bundleSha256", async () => {
		const { repoDir, snapshotsRoot, commitSha: commit1, policy } = setupStandardRepo();
		writeRepoFile(repoDir, "scripts/smoke.mjs", "export const v = 2;\n", 0o755);
		const commit2 = commitAll(repoDir, "v2");
		assert.notEqual(commit1, commit2);

		const b1 = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", rev: commit1, policy, snapshotsRoot });
		const b2 = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", rev: commit2, policy, snapshotsRoot });
		assert.notEqual(b1.manifest.bundleSha256, b2.manifest.bundleSha256);

		// Linked worktree at commit2 shares repoId and exact bundleSha256.
		const wtParent = makeTemp("e5-02-wt-");
		const wtPath = join(wtParent, "linked");
		gitRun(repoDir, ["worktree", "add", "--detach", wtPath, commit2]);
		const bWt = await buildExecutionBundle({ repoRoot: wtPath, workflowId: "research-flow", policy, snapshotsRoot });
		assert.equal(bWt.manifest.repoId, b2.manifest.repoId);
		assert.equal(bWt.manifest.bundleSha256, b2.manifest.bundleSha256);
	});

	test("rejects snapshotsRoot inside main checkout or common Git metadata from linked worktrees while allowing sibling temp dir", async () => {
		const { repoDir, policy } = setupStandardRepo();
		const wtParent = makeTemp("e5-02-wt-roots-");
		const wtPath = join(wtParent, "linked");
		gitRun(repoDir, ["worktree", "add", "--detach", wtPath, "HEAD"]);

		// Main repo common Git metadata rejected.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot: join(repoDir, ".git/bundles") }),
			(err: unknown) => assertBundleErrorCode(err, "unsafe_path") === undefined,
		);
		// Linked worktree own checkout rejected.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: wtPath, workflowId: "research-flow", policy, snapshotsRoot: join(wtPath, ".factory/bundles") }),
			(err: unknown) => assertBundleErrorCode(err, "unsafe_path") === undefined,
		);
		// Main checkout rejected when invoked from linked worktree.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: wtPath, workflowId: "research-flow", policy, snapshotsRoot: join(repoDir, ".factory/bundles") }),
			(err: unknown) => assertBundleErrorCode(err, "unsafe_path") === undefined,
		);
		// Common Git metadata rejected when invoked from linked worktree.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: wtPath, workflowId: "research-flow", policy, snapshotsRoot: join(repoDir, ".git/bundles") }),
			(err: unknown) => assertBundleErrorCode(err, "unsafe_path") === undefined,
		);
		// Worktree-specific Git metadata rejected when invoked from linked worktree.
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: wtPath, workflowId: "research-flow", policy, snapshotsRoot: join(repoDir, ".git/worktrees/linked/bundles") }),
			(err: unknown) => assertBundleErrorCode(err, "unsafe_path") === undefined,
		);
		// Symlinked alias pointing into common Git metadata rejected.
		const aliasParent = makeTemp("e5-02-alias-");
		const aliasPath = join(aliasParent, "to-git-meta");
		symlinkSync(join(repoDir, ".git"), aliasPath);
		await assert.rejects(
			() => buildExecutionBundle({ repoRoot: wtPath, workflowId: "research-flow", policy, snapshotsRoot: join(aliasPath, "bundles") }),
			(err: unknown) => assertBundleErrorCode(err, "unsafe_path") === undefined,
		);
		// Safe sibling directory (even sharing a name prefix with repoDir) succeeds.
		const siblingSnapshots = `${repoDir}-sibling-bundles`;
		tempDirs.push(siblingSnapshots);
		const safeBundle = await buildExecutionBundle({ repoRoot: wtPath, workflowId: "research-flow", policy, snapshotsRoot: siblingSnapshots });
		assert.deepEqual(safeBundle.verifyIntact(), { ok: true });
	});
});

describe("E5-02 local approval receipts and trust verification (trust.ts)", () => {
	test("tracked spec_approve alone is insufficient; both tracked approval and local receipt are required", async () => {
		const { repoDir, snapshotsRoot, receiptsDir, policy } = setupStandardRepo();
		const bundle = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		const store = initAndApproveAllSpecs(repoDir, bundle);
		const trustStore = createTrustStore({ receiptsDir, repoRoot: repoDir });

		// Tracked approval alone -> missing_receipt.
		const onlyTracked = trustStore.verifyAuthorization({
			manifest: bundle.manifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(onlyTracked.ok, false);
		assert.equal(onlyTracked.code, "missing_receipt");

		// Write valid local receipt -> ok!
		const receipt = writeReceiptForBundle(trustStore, bundle);
		assert.equal(receipt.digest, computeReceiptDigest(receipt));
		const authorized = verifyBundleAuthorization({
			bundle,
			trustStore,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
			policy,
			now: "2026-12-19T12:05:00.000Z",
		});
		assert.equal(authorized.ok, true);
		assert.equal(authorized.receipt.digest, receipt.digest);

		// Local receipt alone without tracked approval -> spec_unapproved.
		const withoutTracked = verifyBundleAuthorization({
			bundle,
			trustStore,
			isSpecApproved: () => false,
			policy,
		});
		assert.equal(withoutTracked.ok, false);
		assert.equal(withoutTracked.code, "spec_unapproved");

		// Missing subgraph tracked approval only -> spec_unapproved.
		const onlyWorkflowApproved = verifyBundleAuthorization({
			bundle,
			trustStore,
			isSpecApproved: (id, sha) => id === "research-flow" && sha === bundle.manifest.workflowSha256,
			policy,
		});
		assert.equal(onlyWorkflowApproved.ok, false);
		assert.equal(onlyWorkflowApproved.code, "spec_unapproved");

		// Revoke removes receipt.
		assert.equal(trustStore.revokeReceipt(bundle.manifest.repoId, bundle.manifest.workflowId), true);
		assert.equal(trustStore.revokeReceipt(bundle.manifest.repoId, bundle.manifest.workflowId), false);
		const afterRevoke = verifyBundleAuthorization({
			bundle,
			trustStore,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
			policy,
		});
		assert.equal(afterRevoke.ok, false);
		assert.equal(afterRevoke.code, "missing_receipt");
	});

	test("receipt storage is outside repo, atomic, private (0600), and leaves no temp files", async () => {
		const { repoDir, snapshotsRoot, receiptsDir, policy } = setupStandardRepo();
		assert.throws(
			() => new FileTrustStore(join(repoDir, ".factory/receipts"), { repoRoot: repoDir }),
			(err: unknown) => err instanceof TrustError && err.code === "unsafe_path",
		);

		const bundle = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		const trustStore = createTrustStore({ receiptsDir, repoRoot: repoDir });
		writeReceiptForBundle(trustStore, bundle);

		const repoSubDir = join(receiptsDir, sha256Hex(bundle.manifest.repoId));
		assert.equal(lstatSync(receiptsDir).mode & 0o777, 0o700);
		assert.equal(lstatSync(repoSubDir).mode & 0o777, 0o700);
		const entries = readdirSync(repoSubDir);
		assert.equal(entries.length, 1);
		assert.ok(entries[0].endsWith(".json"));
		const filePath = join(repoSubDir, entries[0]);
		assert.equal(lstatSync(filePath).mode & 0o777, 0o600);
	});

	test("copied receipt from another repo, malformed receipt, symlink, bad mode, and expiry all fail", async () => {
		const setupA = setupStandardRepo();
		const setupB = setupStandardRepo();
		const bundleA = await buildExecutionBundle({ repoRoot: setupA.repoDir, workflowId: "research-flow", policy: setupA.policy, snapshotsRoot: setupA.snapshotsRoot });
		const bundleB = await buildExecutionBundle({ repoRoot: setupB.repoDir, workflowId: "research-flow", policy: setupB.policy, snapshotsRoot: setupB.snapshotsRoot });
		assert.notEqual(bundleA.manifest.repoId, bundleB.manifest.repoId);

		const storeB = initAndApproveAllSpecs(setupB.repoDir, bundleB);
		const trustStore = createTrustStore({ receiptsDir: setupB.receiptsDir });
		const receiptA = writeReceiptForBundle(trustStore, bundleA, { expiresAt: "2026-12-20T00:00:00.000Z" });

		// Copy repo A's receipt into repo B's receipt slot -> repo_mismatch.
		const repoBDir = join(setupB.receiptsDir, sha256Hex(bundleB.manifest.repoId));
		mkdirSync(repoBDir, { recursive: true, mode: 0o700 });
		const repoBReceiptPath = join(repoBDir, `${sha256Hex(bundleB.manifest.workflowId)}.json`);
		writeFileSync(repoBReceiptPath, JSON.stringify(receiptA), { mode: 0o600 });
		const copied = trustStore.verifyAuthorization({
			manifest: bundleB.manifest,
			isSpecApproved: (id, sha) => storeB.isSpecApproved(id, sha),
		});
		assert.equal(copied.ok, false);
		assert.equal(copied.code, "repo_mismatch");

		// Edit repoId in place without recomputing digest -> malformed_receipt.
		writeFileSync(repoBReceiptPath, JSON.stringify({ ...receiptA, repoId: bundleB.manifest.repoId }), { mode: 0o600 });
		const tamperedDigest = trustStore.verifyAuthorization({
			manifest: bundleB.manifest,
			isSpecApproved: (id, sha) => storeB.isSpecApproved(id, sha),
		});
		assert.equal(tamperedDigest.ok, false);
		assert.equal(tamperedDigest.code, "malformed_receipt");
		assert.equal(trustStore.readReceipt(bundleB.manifest.repoId, bundleB.manifest.workflowId), undefined);

		// Malformed JSON -> malformed_receipt.
		writeFileSync(repoBReceiptPath, "{not-json", { mode: 0o600 });
		const badJson = trustStore.verifyAuthorization({
			manifest: bundleB.manifest,
			isSpecApproved: (id, sha) => storeB.isSpecApproved(id, sha),
		});
		assert.equal(badJson.ok, false);
		assert.equal(badJson.code, "malformed_receipt");

		// Wide permissions (0o644) -> unsafe_path.
		const validB = writeReceiptForBundle(trustStore, bundleB, { expiresAt: "2026-12-20T00:00:00.000Z" });
		chmodSync(repoBReceiptPath, 0o644);
		const widePerm = trustStore.verifyAuthorization({
			manifest: bundleB.manifest,
			isSpecApproved: (id, sha) => storeB.isSpecApproved(id, sha),
		});
		assert.equal(widePerm.ok, false);
		assert.equal(widePerm.code, "unsafe_path");

		// Symlink receipt -> unsafe_path.
		const realTarget = join(makeTemp("e5-02-realrcpt-"), "r.json");
		writeFileSync(realTarget, JSON.stringify(validB), { mode: 0o600 });
		rmSync(repoBReceiptPath);
		symlinkSync(realTarget, repoBReceiptPath);
		const symlinked = trustStore.verifyAuthorization({
			manifest: bundleB.manifest,
			isSpecApproved: (id, sha) => storeB.isSpecApproved(id, sha),
		});
		assert.equal(symlinked.ok, false);
		assert.equal(symlinked.code, "unsafe_path");

		// Expiry check.
		rmSync(repoBReceiptPath);
		writeReceiptForBundle(trustStore, bundleB, { expiresAt: "2026-12-20T00:00:00.000Z" });
		const expired = trustStore.verifyAuthorization({
			manifest: bundleB.manifest,
			isSpecApproved: (id, sha) => storeB.isSpecApproved(id, sha),
			now: "2026-12-20T00:00:00.000Z",
		});
		assert.equal(expired.ok, false);
		assert.equal(expired.code, "expired");

		// Direct validateApprovalReceipt rejects unknown keys and non-human approvedBy.
		assert.equal(validateApprovalReceipt({ ...validB, extra: 1 }).ok, false);
		assert.equal(validateApprovalReceipt({ ...validB, approvedBy: "agent" }).ok, false);
		assert.equal(resolveReceiptsDir({ homeDir: "/tmp/h", env: {} }), "/tmp/h/.local/state/pi-factory/workflow-receipts");
	});

	test("script, prompt, nested spec, policy escalation, or capability drift invalidates authorization", async () => {
		const { repoDir, snapshotsRoot, receiptsDir, binDir, policy, subgraph } = setupStandardRepo();
		const trustStore = createTrustStore({ receiptsDir, repoRoot: repoDir });

		const b0 = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		const store = initAndApproveAllSpecs(repoDir, b0);
		writeReceiptForBundle(trustStore, b0);
		assert.equal(
			verifyBundleAuthorization({ bundle: b0, trustStore, isSpecApproved: (id, sha) => store.isSpecApproved(id, sha), policy }).ok,
			true,
		);

		// 1. Policy escalation (raising concurrency or resource capacity or changing role model) invalidates old receipt immediately.
		const escalatedConcurrency = createDefaultLocalPolicy({
			roles: policy.roles,
			limits: { maxConcurrency: 4 },
		});
		const escCheck1 = verifyBundleAuthorization({
			bundle: b0,
			trustStore,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
			policy: escalatedConcurrency,
		});
		assert.equal(escCheck1.ok, false);
		assert.equal(escCheck1.code, "policy_drift");

		const escalatedCapacity = createDefaultLocalPolicy({
			roles: policy.roles,
			resources: { verifier: 2 },
		});
		const bCap = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy: escalatedCapacity, snapshotsRoot });
		const escCheck2 = trustStore.verifyAuthorization({
			manifest: bCap.manifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(escCheck2.ok, false);
		assert.equal(escCheck2.code, "policy_drift");

		const changedRoleModel = createDefaultLocalPolicy({
			roles: {
				proposer: {
					...policy.roles.proposer,
					model: "mock-model-v2",
				},
			},
		});
		const bRole = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy: changedRoleModel, snapshotsRoot });
		const escCheck3 = trustStore.verifyAuthorization({
			manifest: bRole.manifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(escCheck3.ok, false);
		assert.equal(escCheck3.code, "policy_drift");

		// 2. Changing script alone (tracked spec hashes unchanged!) invalidates authorization.
		writeRepoFile(repoDir, "scripts/smoke.mjs", "export const changed = true;\n", 0o755);
		commitAll(repoDir, "change script only");
		const bScript = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		const scriptDrift = trustStore.verifyAuthorization({
			manifest: bScript.manifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(scriptDrift.ok, false);
		assert.equal(scriptDrift.code, "commit_mismatch");

		// 3. Changing script executable mode alone invalidates authorization.
		const origCommitScript = b0.manifest.commitSha;
		const b0Again = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", rev: origCommitScript, policy, snapshotsRoot });
		assert.equal(b0Again.manifest.bundleSha256, b0.manifest.bundleSha256);
		chmodSync(join(repoDir, "scripts/smoke.mjs"), 0o644);
		commitAll(repoDir, "drop exec bit");
		const bMode = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		assert.notEqual(bMode.manifest.bundleSha256, bScript.manifest.bundleSha256);

		// 4. Changing prompt alone invalidates authorization.
		writeRepoFile(repoDir, "prompts/propose.md", "# Propose v2\nDifferent prompt.\n", 0o644);
		commitAll(repoDir, "change prompt only");
		const bPrompt = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		const promptDrift = trustStore.verifyAuthorization({
			manifest: bPrompt.manifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(promptDrift.ok, false);

		// 5. Changing nested subgraph invalidates authorization even when workflow spec is unchanged.
		const modifiedSub: SubGraphSpec = { ...subgraph, label: "Smoke Subgraph v2" };
		writeRepoFile(repoDir, ".factory/subgraphs/smoke-sub.json", `${JSON.stringify(modifiedSub, null, 2)}\n`);
		commitAll(repoDir, "change nested subgraph");
		const bNested = await buildExecutionBundle({ repoRoot: repoDir, workflowId: "research-flow", policy, snapshotsRoot });
		assert.equal(bNested.manifest.workflowSha256, b0.manifest.workflowSha256);
		assert.notEqual(specSha256(modifiedSub), specSha256(subgraph));
		const nestedDrift = trustStore.verifyAuthorization({
			manifest: bNested.manifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(nestedDrift.ok, false);
		assert.equal(nestedDrift.code, "spec_unapproved");

		// 6. Receipt approved in main repo works in a linked worktree of the same repo.
		const wtParent = makeTemp("e5-02-wt2-");
		const wtPath = join(wtParent, "wt");
		gitRun(repoDir, ["worktree", "add", "--detach", wtPath, b0.manifest.commitSha]);
		const bWt = await buildExecutionBundle({ repoRoot: wtPath, workflowId: "research-flow", policy, snapshotsRoot });
		const wtAuth = verifyBundleAuthorization({
			bundle: bWt,
			trustStore,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
			policy,
		});
		assert.equal(wtAuth.ok, true);

		// 7. In-memory manifest tampering caught by verifyAuthorization.
		const tamperedManifest = {
			...b0.manifest,
			effectiveLimits: { ...b0.manifest.effectiveLimits, maxConcurrency: 16 },
		};
		const tamperedAuth = trustStore.verifyAuthorization({
			manifest: tamperedManifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(tamperedAuth.ok, false);
		assert.equal(tamperedAuth.code, "bundle_drift");

		// Manifest omitting the root workflow from specs fails closed even if hash is recomputed.
		const unsignedNoRoot = {
			...b0.manifest,
			specs: b0.manifest.specs.filter((s) => s.kind !== "workflow"),
		};
		const manifestNoRoot = { ...unsignedNoRoot, bundleSha256: computeBundleSha256(unsignedNoRoot) };
		const noRootAuth = trustStore.verifyAuthorization({
			manifest: manifestNoRoot,
			isSpecApproved: () => true,
		});
		assert.equal(noRootAuth.ok, false);
		assert.equal(noRootAuth.code, "bundle_drift");

		// 8. Independent receipt.bundleSha256 and receipt.workflowSha256 binding checks
		// holding repoId, workflowId, commitSha, and policySha256 identical.
		const b0WithData = await buildExecutionBundle({
			repoRoot: repoDir,
			workflowId: "research-flow",
			rev: b0.manifest.commitSha,
			policy,
			snapshotsRoot,
			declaredFiles: ["data/rubric.json"],
		});
		assert.equal(b0WithData.manifest.repoId, b0.manifest.repoId);
		assert.equal(b0WithData.manifest.workflowId, b0.manifest.workflowId);
		assert.equal(b0WithData.manifest.commitSha, b0.manifest.commitSha);
		assert.equal(b0WithData.manifest.workflowSha256, b0.manifest.workflowSha256);
		assert.equal(b0WithData.manifest.policySha256, b0.manifest.policySha256);
		assert.notEqual(b0WithData.manifest.bundleSha256, b0.manifest.bundleSha256);

		// Only bundleSha256 differs (receipt is for b0, bundle is b0WithData).
		writeReceiptForBundle(trustStore, b0);
		const bundleHashDrift = trustStore.verifyAuthorization({
			manifest: b0WithData.manifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(bundleHashDrift.ok, false);
		assert.equal(bundleHashDrift.code, "bundle_drift");
		assert.match(bundleHashDrift.message, /bundleSha256/);

		// Only workflowSha256 differs (holding repoId, workflowId, commitSha, policySha256, and bundleSha256 identical).
		writeReceiptForBundle(trustStore, b0, { workflowSha256: "a".repeat(64) });
		const workflowHashDrift = trustStore.verifyAuthorization({
			manifest: b0.manifest,
			isSpecApproved: (id, sha) => store.isSpecApproved(id, sha),
		});
		assert.equal(workflowHashDrift.ok, false);
		assert.equal(workflowHashDrift.code, "bundle_drift");
		assert.match(workflowHashDrift.message, /workflowSha256/);

		void binDir;
		void verifySnapshotDir;
	});
});
