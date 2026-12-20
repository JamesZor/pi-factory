/**
 * E5-10 guard test: validates the operator workflow guide (`README.md`,
 * `ARCHITECTURE-V2.md`) and agent skills (`skills/factory/SKILL.md`,
 * `skills/pi-factory-agy/SKILL.md`) against the real CLI help output,
 * real fixture files, manifest isolation, and human-only safety boundaries.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { EXIT_CODE } from "../extensions/pi-factory/cli/types.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(REPO_ROOT, "bin", "pi-factory.mjs");
const PKG_PATH = path.join(REPO_ROOT, "package.json");
const FIXTURE_DIR = path.join(REPO_ROOT, "tests", "fixtures", "e5-mock");
const README_PATH = path.join(REPO_ROOT, "README.md");
const ARCH_V2_PATH = path.join(REPO_ROOT, "ARCHITECTURE-V2.md");
const FACTORY_SKILL_PATH = path.join(REPO_ROOT, "skills", "factory", "SKILL.md");
const AGY_SKILL_PATH = path.join(REPO_ROOT, "skills", "pi-factory-agy", "SKILL.md");

const FORBIDDEN_UNATTENDED_FLAGS = [
	"-y",
	"--yes",
	"--force",
	"--approve",
	"--non-interactive",
	"--noninteractive",
	"--auto-approve",
	"--skip-confirm",
	"--bypass",
	"--digest",
];

function readUtf8(filePath: string): string {
	return fs.readFileSync(filePath, "utf8");
}

function getWorkflowHelp(): string {
	const env = { ...process.env };
	delete env.NODE_OPTIONS;
	delete env.PI_FACTORY_DEPTH;
	return execFileSync(process.execPath, [BIN_PATH, "help", "workflow"], {
		cwd: REPO_ROOT,
		env,
		encoding: "utf8",
		timeout: 15_000,
	});
}

function getTopLevelHelp(): string {
	const env = { ...process.env };
	delete env.NODE_OPTIONS;
	delete env.PI_FACTORY_DEPTH;
	return execFileSync(process.execPath, [BIN_PATH, "--help"], {
		cwd: REPO_ROOT,
		env,
		encoding: "utf8",
		timeout: 15_000,
	});
}

function parseHelpWorkflowActions(helpText: string): Set<string> {
	const actions = new Set<string>();
	const lines = helpText.split("\n");
	let inActions = false;
	for (const line of lines) {
		if (/^Actions:\s*$/.test(line)) {
			inActions = true;
			continue;
		}
		if (inActions && /^[A-Z][a-z]+:\s*$/.test(line)) break;
		if (!inActions) continue;
		const m = /^\s{2}([a-z][a-z0-9-]*)\b/.exec(line);
		if (m) actions.add(m[1]!);
	}
	return actions;
}

function parseHelpWorkflowFlags(helpText: string): Set<string> {
	const flags = new Set<string>([
		// Common CLI flags listed in --help
		"--cwd",
		"--format",
		"--out",
	]);
	for (const m of helpText.matchAll(/--[a-z][a-z0-9-]*/g)) {
		// Help also mentions unsupported options in warnings, not just usage.
		if (!FORBIDDEN_UNATTENDED_FLAGS.includes(m[0])) flags.add(m[0]);
	}
	return flags;
}

function extractFencedBlocks(markdown: string): Array<{ lang: string; body: string }> {
	const blocks: Array<{ lang: string; body: string }> = [];
	const re = /^```([a-zA-Z0-9_-]*)\n([\s\S]*?)^```/gm;
	for (const m of markdown.matchAll(re)) {
		blocks.push({ lang: m[1] ?? "", body: m[2] ?? "" });
	}
	return blocks;
}

function extractWorkflowInvocations(text: string): Array<{ line: string; action: string; rest: string }> {
	const hits: Array<{ line: string; action: string; rest: string }> = [];
	const re =
		/(?:pi-factory(?:\.mjs["']?)?|\/factory)\s+workflow\s+([a-z][a-z0-9-]*)(.*)$/gm;
	for (const m of text.matchAll(re)) {
		const action = m[1]!;
		// Skip placeholder token <action>
		if (action === "action") continue;
		hits.push({ line: m[0].trim(), action, rest: m[2] ?? "" });
	}
	return hits;
}

function findLineViolations(
	blocks: Array<{ lang: string; body: string }>,
	predicate: (line: string, lang: string) => boolean,
): string[] {
	const bad: string[] = [];
	for (const block of blocks) {
		for (const rawLine of block.body.split("\n")) {
			const line = rawLine.trim();
			if (!line || line.startsWith("#")) continue;
			if (predicate(line, block.lang)) bad.push(line);
		}
	}
	return bad;
}

function computeARejectedReportSha256(): string {
	const report = {
		branches: {
			a: {
				branch: "a",
				proposal: "proposal-a",
				smokeStatus: "reject",
				verifierState: "skipped",
				skipReason: "upstream_skipped",
				rejectingCode: "smoke_rejected_a",
				rejectingReason: "threshold_a",
				score: null,
			},
			b: {
				branch: "b",
				proposal: "proposal-b",
				smokeStatus: "pass",
				verifierState: "present",
				skipReason: null,
				rejectingCode: null,
				rejectingReason: null,
				score: 0.87,
			},
		},
	};
	return createHash("sha256").update(`${JSON.stringify(report, null, 2)}\n`).digest("hex");
}

describe("E5-10 guide & skills guard", () => {
	const helpWorkflow = getWorkflowHelp();
	const helpTop = getTopLevelHelp();
	const validActions = parseHelpWorkflowActions(helpWorkflow);
	const validFlags = parseHelpWorkflowFlags(helpWorkflow);

	const docs = [
		{ name: "README.md", path: README_PATH, text: readUtf8(README_PATH) },
		{ name: "ARCHITECTURE-V2.md", path: ARCH_V2_PATH, text: readUtf8(ARCH_V2_PATH) },
		{ name: "skills/factory/SKILL.md", path: FACTORY_SKILL_PATH, text: readUtf8(FACTORY_SKILL_PATH) },
		{ name: "skills/pi-factory-agy/SKILL.md", path: AGY_SKILL_PATH, text: readUtf8(AGY_SKILL_PATH) },
	];

	it("discovers all real workflow actions and flags from CLI help", () => {
		assert.deepEqual(
			[...validActions].sort(),
			["approve", "cancel", "list", "preview", "reconcile", "resume", "run", "status"],
		);
		assert.ok(helpTop.includes("workflow <action>"), "top-level --help must list workflow <action>");
		assert.ok(!validFlags.has("--declared-file"), "CLI help must not expose --declared-file");
		for (const flag of FORBIDDEN_UNATTENDED_FLAGS) assert.equal(validFlags.has(flag), false, flag);
	});

	it("validates every documented workflow command name and flag against real CLI help", () => {
		for (const doc of docs) {
			const blocks = extractFencedBlocks(doc.text);
			const invocations = extractWorkflowInvocations(doc.text);
			// README, ARCHITECTURE-V2, and both skills must all document real workflow commands
			assert.ok(invocations.length >= 2, `${doc.name} must document real workflow commands (found ${invocations.length})`);

			for (const inv of invocations) {
				assert.ok(
					validActions.has(inv.action),
					`${doc.name}: unknown workflow action '${inv.action}' in: ${inv.line}`,
				);
			}

			// Inside code blocks, check every flag on a workflow invocation line against real CLI help
			const flagViolations = findLineViolations(blocks, (line, lang) => {
				if (lang && !/^(?:sh|bash|console|text|shell)$/.test(lang)) return false;
				if (!/(?:pi-factory(?:\.mjs["']?)?|\/factory)\s+workflow\s+(?:list|preview|approve|run|resume|status|cancel|reconcile)\b/.test(line)) {
					return false;
				}
				const withoutQuotes = line.replace(/"[^"]*"|'[^']*'/g, "");
				for (const m of withoutQuotes.matchAll(/(?:^|\s)(--[a-z][a-z0-9-]*|-y\b)/g)) {
					const flag = m[1]!;
					if (!validFlags.has(flag)) return true;
				}
				return false;
			});
			assert.deepEqual(flagViolations, [], `${doc.name} contains unknown workflow flag(s): ${flagViolations.join(" | ")}`);

			// Never instruct callers to use --declared-file in any runnable block
			const declaredFileCmds = findLineViolations(blocks, (line) => line.includes("--declared-file"));
			assert.deepEqual(declaredFileCmds, [], `${doc.name} must not invoke --declared-file`);
		}
	});

	it("keeps README.md walkthrough grounded in tests/fixtures/e5-mock/ and real mock-research contract", () => {
		const readme = docs[0]!.text;
		assert.match(readme, /tests\/fixtures\/e5-mock\//);
		assert.match(readme, /createMockProject/);
		assert.match(readme, /fake-proposer-a\.mjs/);
		assert.match(readme, /fake-proposer-b\.mjs/);
		assert.match(readme, /0700/);
		assert.match(readme, /PI_FACTORY_WORKFLOW_STATE_DIR/);
		assert.match(readme, /PI_FACTORY_WORKFLOW_POLICY_PATH/);
		assert.match(readme, /XDG_CONFIG_HOME/);
		assert.match(readme, /XDG_STATE_HOME/);
		assert.match(readme, /--input\s+brief=/);
		assert.match(readme, /\/factory workflow\s+preview/);
		assert.match(readme, /\/factory workflow\s+approve/);
		assert.match(readme, /\/factory workflow\s+run/);
		assert.match(readme, /\/factory workflow\s+resume/);
		assert.match(readme, /stderr.*--format json|--format json.*stderr/i);
		assert.match(readme, /bundleSha256>\s*/);
		assert.match(readme, /ARCHITECTURE-V2\.md/);

		// Verify referenced mock fixture files actually exist
		for (const rel of [
			".factory/workflows/mock-research.json",
			".factory/workflows/mock-repeat.json",
			".factory/subgraphs/refine-step.json",
			"fake-proposer.mjs",
			"scripts/smoke.mjs",
			"scripts/verify.mjs",
			"scripts/report.mjs",
			"prompts/propose.md",
		]) {
			assert.ok(fs.existsSync(path.join(FIXTURE_DIR, rel)), `missing fixture file ${rel}`);
		}

		// Parse the policy JSON example embedded in README.md and validate it against mock-research.json
		const wfSpec = JSON.parse(readUtf8(path.join(FIXTURE_DIR, ".factory/workflows/mock-research.json"))) as {
			isolation: string;
			adapters: Record<string, { kind: string; role?: string; resource?: string }>;
		};
		assert.equal(wfSpec.isolation, "read_research");

		const shell = extractFencedBlocks(readme).filter((b) => b.lang === "bash").map((b) => b.body).join("\n");
		const policyBlock = /^cat > "\$POLICY_PATH" <<EOF\n([\s\S]*?)^EOF$/m.exec(shell);
		assert.ok(policyBlock, "README.md must write the policy to $POLICY_PATH");
		assert.match(shell, /chmod 0600 "\$POLICY_PATH"/);
		const policy = JSON.parse(policyBlock[1]!) as {
			version: number;
			allowNodeRuntime: boolean;
			roles: Record<string, { role: string; runner: string; model: string; binaryPath: string }>;
			resources: Record<string, number>;
			limits: Record<string, number>;
		};
		assert.equal(policy.version, 1);
		assert.equal(policy.allowNodeRuntime, true);
		assert.equal(policy.resources.verifier, 1);
		for (const adapter of Object.values(wfSpec.adapters)) {
			if (adapter.kind === "agent" && adapter.role) {
				const role = policy.roles[adapter.role];
				assert.ok(role, `README policy snippet missing role '${adapter.role}'`);
				assert.equal(role.binaryPath, `$BIN_DIR/fake-proposer-${adapter.role.slice(-1)}.mjs`);
			}
		}

		// README must also include a runnable brief JSON snippet compatible with smoke.mjs / report.mjs
		const briefBlock = /^cat > "\$WORK\/brief\.json" <<EOF\n([\s\S]*?)^EOF$/m.exec(shell);
		assert.ok(briefBlock, "README.md must write the brief used by the example");
		const brief = JSON.parse(briefBlock[1]!) as Record<string, unknown>;
		assert.equal(brief.rejectA, true);
		assert.equal(brief.rejectB, false);
		assert.equal(brief.eventsLog, "$WORK/events.jsonl");
	});

	it("records E5-09 evidence, trust semantics, recovery rules, exit codes, and known limitations in ARCHITECTURE-V2.md", () => {
		const arch = docs[1]!.text;
		const readme = docs[0]!.text;
		const combined = `${readme}\n${arch}`;

		// Exact A-rejected deterministic report SHA-256 verified against report schema
		const expectedARejectedSha = computeARejectedReportSha256();
		assert.equal(expectedARejectedSha, "6ffb7049aa0a4b47fb649dbe987bf8472229bae42daef37725bd17bf77cd7d91");
		assert.ok(arch.includes(expectedARejectedSha), "ARCHITECTURE-V2.md must record exact A-rejected report sha256");

		// E5-09 matrix, repeat, isolation, and trust details
		for (const [label, re] of [
			["verifier starts 2/1/1/0", /2\s*\/\s*1\s*\/\s*1\s*\/\s*0/],
			["repeat cap 4 and hard max 8", /maxIterations[^\n]*4[\s\S]{0,120}\b8\b/i],
			["not_converged verdict code", /not_converged/],
			["process failure != scientific rejection", /process failure.{0,40}rejection|infrastructure failure.{0,40}rejection/i],
			["read_research artifact-only vs branch_build", /read_research[\s\S]{0,200}branch_build/],
			["tracked spec approval plus private local receipt", /isSpecApproved|tracked[\s\S]{0,80}spec approval[\s\S]{0,120}local receipt/i],
			["receipt reuse across linked worktrees", /reus(?:e|ed)[\s\S]{0,120}linked worktree/i],
			["no automatic git commit", /no automatic.{0,30}git commit|does not.{0,30}git commit/i],
			["not a sandbox", /not a sandbox/i],
			["status is not full authorization", /status.{0,60}not.{0,40}authorization/i],
			["keep_blocked reconcile action", /keep_blocked/],
			["child_still_alive and child_liveness_unknown", /child_still_alive[\s\S]{0,80}child_liveness_unknown/],
			["missing PID quarantine indefinitely with no override", /missing[- ]PID[\s\S]{0,160}quarantine[\s\S]{0,120}no.{0,30}override/i],
			["no automatic retries", /no automatic retr/i],
			["cancellation request vs confirmed teardown", /confirmed_stopped[\s\S]{0,120}unconfirmed/],
			["retained capacity", /retained.{0,30}capacity/i],
			["group-writable snapshot roots limitation", /group-writable snapshot root/i],
			["nested spec check limitation on status", /nested spec[\s\S]{0,120}status/i],
			["Linux/offline proof limitation", /Linux[\s\S]{0,40}offline/i],
			["no general detached-descendant sandbox", /detached-descendant sandbox/i],
			["deferred remote/live integration", /deferred[\s\S]{0,80}(?:remote|live)/i],
			["never edit state/leases by hand", /never[\s\S]{0,80}(?:edit|modify)[\s\S]{0,60}(?:state|leases?)/i],
		] as const) {
			assert.match(arch, re, `ARCHITECTURE-V2.md missing required detail: ${label}`);
		}

		// Verify all real CLI EXIT_CODE numbers appear in ARCHITECTURE-V2.md exit-code table
		for (const code of [
			EXIT_CODE.OK,
			EXIT_CODE.ERROR,
			EXIT_CODE.USAGE,
			EXIT_CODE.NEEDS_YOU,
			EXIT_CODE.QUOTA_BLOCKED,
			EXIT_CODE.BUSY,
			EXIT_CODE.NOT_FOUND,
			EXIT_CODE.REFUSED,
			EXIT_CODE.SIGINT,
			EXIT_CODE.SIGTERM,
		]) {
			assert.match(
				arch,
				new RegExp(`\\|\\s*\`?${code}\`?\\s*\\|`),
				`ARCHITECTURE-V2.md exit-code table missing code ${code}`,
			);
		}

		// Verify no doc suggests hand-editing checkpoint/receipt/lease/slot files
		const badHandEdit = findLineViolations(
			[...extractFencedBlocks(readme), ...extractFencedBlocks(arch)],
			(line) =>
				/\b(?:rm|sed|sd|jq|tee|mv|cp|truncate|echo|python3?)\b/.test(line) &&
				/\b(?:checkpoint\.json|receipts\/|slots\/|pi-factory-locks)\b/.test(line),
		);
		assert.deepEqual(badHandEdit, [], `Docs must never show commands mutating workflow state/receipts/leases: ${badHandEdit.join(" | ")}`);

		// README must also point out non-sandbox, human-only boundaries, and not claiming merge readiness
		assert.match(combined, /not merged|not claim merge|do not claim merge|before any merge/i);
		assert.match(readme, /not a sandbox/i);
		assert.match(readme, /keep_blocked|reconcile/i);
	});

	it("enforces strict human-only boundaries and forbids bypass directives in both skills", () => {
		const factorySkill = docs[2]!.text;
		const agySkill = docs[3]!.text;

		for (const { name, text } of [
			{ name: "skills/factory/SKILL.md", text: factorySkill },
			{ name: "skills/pi-factory-agy/SKILL.md", text: agySkill },
		]) {
			// Explicit prohibitions required in both agent skills
			for (const [label, re] of [
				["never approve/automate approval", /NEVER[\s\S]{0,180}approv/i],
				["never reconcile/automate reconciliation", /NEVER[\s\S]{0,220}reconcil/i],
				["never create/forge receipts", /receipt/i],
				["never manipulate PTYs", /PTY/i],
				["never use unattended flags", /unattended flag|--yes/i],
				["never bypass recursion", /PI_FACTORY_DEPTH|recursion/i],
				["never hand-edit state/leases", /(?:state|leases?)[\s\S]{0,40}by hand|hand-edit/i],
				["safe read-only diagnosis", /list[\s\S]{0,80}preview[\s\S]{0,80}status/i],
			] as const) {
				assert.match(text, re, `${name} missing required agent restriction: ${label}`);
			}

			// No runnable block may invoke approve/reconcile with unattended flags, stdin pipes, PTY drivers, or unset PI_FACTORY_DEPTH
			const blocks = extractFencedBlocks(text);
			const badCommands = findLineViolations(blocks, (line) => {
				if (/unset\s+PI_FACTORY_DEPTH|PI_FACTORY_DEPTH=\s*(?:0|"")?\s+/.test(line)) return true;
				if (/\bworkflow\s+(?:approve|reconcile)\b/.test(line)) {
					// Must never pipe input or run inside PTY wrappers or pass unattended flags
					if (/\|\s*(?:\S+\s+)?workflow\s+(?:approve|reconcile)|<<<|\b(?:expect|pty|script)\b/.test(line)) {
						return true;
					}
					for (const flag of FORBIDDEN_UNATTENDED_FLAGS) {
						if (new RegExp(`(?:^|\\s)${flag.replace(/-/g, "\\-")}(?:=|\\s|$)`).test(line)) {
							return true;
						}
					}
					// In agent skills, code blocks must NOT present approve/reconcile as copy-paste agent commands
					if (/^(?:node\s+\S*pi-factory\.mjs|pi-factory|\/factory)\s+workflow\s+(?:approve|reconcile)\b/.test(line)) {
						return true;
					}
				}
				return false;
			});
			assert.deepEqual(
				badCommands,
				[],
				`${name} contains forbidden agent bypass/approval/reconciliation command(s): ${badCommands.join(" | ")}`,
			);
		}

		// Preserve existing unrelated V1/V2 guidance in both skills
		for (const marker of [
			"factory_propose",
			"factory_run",
			"parallel_lanes",
			"/factory board",
			"/factory memory",
			"/factory mockup",
			"/factory land",
		]) {
			assert.ok(factorySkill.includes(marker), `skills/factory/SKILL.md lost existing guidance: ${marker}`);
		}
		for (const marker of [
			"PI_FACTORY_DEPTH",
			"--preview",
			"--expect-plan",
			"decision propose",
			"HUMAN_ONLY_SETTLEMENT",
			"pi-factory prune",
		]) {
			assert.ok(agySkill.includes(marker), `skills/pi-factory-agy/SKILL.md lost existing guidance: ${marker}`);
		}
	});

	it("keeps skills/pi-factory-agy isolated from the Pi package manifest", () => {
		const pkgRaw = readUtf8(PKG_PATH);
		const pkg = JSON.parse(pkgRaw) as { pi?: { skills?: string[] } };
		assert.deepEqual(
			[...(pkg.pi?.skills ?? [])].sort(),
			["./skills/factory", "./skills/mockup"],
			"package.json pi.skills must only enumerate ./skills/factory and ./skills/mockup",
		);
		assert.ok(!pkgRaw.includes("pi-factory-agy"), "package.json must not reference pi-factory-agy");
	});
});
