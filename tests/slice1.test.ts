/**
 * pi-factory Slice 1 tests: JIT structural recon, engine autoRecon seat + widget, shared FIFO UI lock,
 * D5:hybrid launcher, factory_propose, /factory launch|review|build, skill + prompt templates.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { visibleWidth } from "@earendil-works/pi-tui";

import { FactoryEngine, RECON_SEAT_ID, shouldAutoRecon } from "../extensions/pi-factory/engine.ts";
import piFactory from "../extensions/pi-factory/index.ts";
import { RECON_MAX_CARD_CHARS, extractSignatures, formatReconCard, isInside, runStructuralRecon } from "../extensions/pi-factory/recon.ts";
import type { AgentRunner, ReconSignature, RunOptions, RunnerResult, SurfaceMode } from "../extensions/pi-factory/types.ts";
import {
	CUSTOMISE_OPTION,
	LAUNCHER_OPTIONS,
	LAUNCH_OPTION,
	SOLO_OPTION,
	SWITCH_MODE_OPTION,
	UI_LOCK_KEY,
	UNAVAILABLE_REASON,
	alignAndBuildRunInput,
	inferCheckCommand,
	inferLenses,
	withUiLock,
} from "../extensions/pi-factory/ui/launcher.ts";
import { renderFactoryWidget } from "../extensions/pi-factory/ui/widget.ts";

// Hermetic: this suite exercises the extension entry, which (correctly) registers nothing inside a
// pi-factory child. Builders run with PI_FACTORY_CHILD=1, so never inherit it here.
delete process.env.PI_FACTORY_CHILD;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-factory-s1-"));
process.env.PI_FACTORY_RUNS_DIR = path.join(TMP, "runs");

after(() => {
	fs.rmSync(TMP, { recursive: true, force: true });
});

function sh(cwd: string, cmd: string, args: string[]): string {
	return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

let counter = 0;
function writeFiles(dir: string, files: Record<string, string>): void {
	for (const [rel, content] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
		fs.writeFileSync(path.join(dir, rel), content);
	}
}
function makeRepo(files: Record<string, string> = { "README.md": "hello\n" }, opts: { commit?: boolean } = {}): string {
	const dir = path.join(TMP, `repo-${++counter}`);
	fs.mkdirSync(dir, { recursive: true });
	sh(dir, "git", ["init", "-q", "-b", "main"]);
	sh(dir, "git", ["config", "user.email", "t@example.com"]);
	sh(dir, "git", ["config", "user.name", "t"]);
	sh(dir, "git", ["config", "commit.gpgsign", "false"]);
	writeFiles(dir, files);
	if (opts.commit !== false) {
		sh(dir, "git", ["add", "-A"]);
		sh(dir, "git", ["commit", "-q", "-m", "init"]);
	}
	return dir;
}
function commitAll(dir: string, msg: string): void {
	sh(dir, "git", ["add", "-A"]);
	sh(dir, "git", ["commit", "-q", "-m", msg]);
}

const TS_SAMPLE = `// header comment
import fs from "node:fs";

export function alpha(x: number): number {
	return x + 1;
}

export class Beta {
	method(): void {}
}
export interface Gamma {
	a: string;
}
export type Delta = string | number;
export const EPSILON = 42;
export default async function () {}
function internalHelper() {}
`;

// --- recon ---------------------------------------------------------------------------------

describe("runStructuralRecon", () => {
	test("extracts real TS/JS declarations with 1-indexed line numbers from dirty files", async () => {
		const dir = makeRepo({ "README.md": "x\n", "extensions/a.ts": "export const old = 1;\n" });
		writeFiles(dir, { "extensions/a.ts": TS_SAMPLE, "lib/b.mjs": "export async function gamma() {}\nclass K {}\n" });
		const r = await runStructuralRecon({ cwd: dir });
		assert.equal(r.isGit, true);
		assert.equal(r.branch, "main");
		assert.match(r.head, /^[0-9a-f]{4,}$/);
		assert.deepEqual([...r.dirtyPaths].sort(), ["extensions/a.ts", "lib/b.mjs"]);
		const byName = new Map(r.signatures.map((s) => [`${s.file}:${s.name}`, s]));
		assert.equal(byName.get("extensions/a.ts:alpha")?.line, 4);
		assert.equal(byName.get("extensions/a.ts:alpha")?.kind, "export function");
		assert.equal(byName.get("extensions/a.ts:Beta")?.line, 8);
		assert.equal(byName.get("extensions/a.ts:Gamma")?.line, 11);
		assert.equal(byName.get("extensions/a.ts:Delta")?.line, 14);
		assert.equal(byName.get("extensions/a.ts:EPSILON")?.line, 15);
		assert.equal(byName.get("extensions/a.ts:(default)")?.line, 16);
		assert.equal(byName.get("extensions/a.ts:internalHelper")?.line, 17);
		assert.equal(byName.get("lib/b.mjs:gamma")?.line, 1);
		assert.equal(byName.get("lib/b.mjs:K")?.line, 2);
		assert.ok(!r.signatures.some((s) => s.name === "method"), "class members are not top-level signatures");
		assert.match(r.contextCard, /JIT recon · branch main @ /);
		assert.match(r.contextCard, /L4 export function alpha\(x: number\): number \{/);
		assert.ok(r.durationMs < 1000, `recon took ${r.durationMs}ms`);
	});

	test("Python / Go / Rust signatures", () => {
		const py = extractSignatures("m.py", "import os\n\nclass Foo:\n    def bar(self):\n        pass\n\nasync def baz():\n    pass\n");
		assert.deepEqual(py.map((s) => [s.kind, s.name, s.line]), [["class", "Foo", 3], ["method", "bar", 4], ["def", "baz", 7]]);
		const go = extractSignatures("m.go", "package m\n\ntype S struct {\n}\nfunc (s *S) M() {}\nfunc F() {}\n");
		assert.deepEqual(go.map((s) => [s.kind, s.name, s.line]), [["struct", "S", 3], ["method", "M", 5], ["func", "F", 6]]);
		const rs = extractSignatures("m.rs", "pub struct P;\nfn f() {}\npub(crate) async fn g() {}\nenum E {}\n");
		assert.deepEqual(rs.map((s) => [s.kind, s.name, s.line]), [["struct", "P", 1], ["fn", "f", 2], ["fn", "g", 3], ["enum", "E", 4]]);
	});

	test("clean tree: HEAD~1..HEAD paths drive candidates", async () => {
		const dir = makeRepo({ "README.md": "x\n" });
		writeFiles(dir, { "src/new.ts": "export function fresh() {}\n" });
		commitAll(dir, "second");
		const r = await runStructuralRecon({ cwd: dir });
		assert.deepEqual(r.dirtyPaths, []);
		assert.deepEqual(r.changedPaths, ["src/new.ts"]);
		assert.deepEqual(r.files, ["src/new.ts"]);
		assert.ok(r.signatures.some((s) => s.name === "fresh"));
		assert.match(r.contextCard, /Recent \(HEAD~1\.\.HEAD, base [0-9a-f]{12}\): src\/new\.ts/);
		assert.equal(r.recentBase, sh(dir, "git", ["rev-parse", "HEAD~1"]).trim());
	});

	test("caps the card to maxLines (default 40) and 3500 chars; ≤12 files; skips files >256 KB", async () => {
		const files: Record<string, string> = { "README.md": "x\n" };
		const big = Array.from({ length: 60 }, (_, i) => `export const value_${i}_${"x".repeat(150)} = ${i};`).join("\n");
		for (let i = 0; i < 16; i++) files[`src/f${String(i).padStart(2, "0")}.ts`] = big;
		const dir = makeRepo(files);
		writeFiles(dir, { "src/huge.ts": `export const HUGE = 1;\n${"// pad\n".repeat(60_000)}` });
		for (const [rel, content] of Object.entries(files)) if (rel.startsWith("src/")) fs.writeFileSync(path.join(dir, rel), `${content}\n// dirty`);
		const r = await runStructuralRecon({ cwd: dir });
		const lines = r.contextCard.split("\n");
		assert.ok(lines.length <= 40, `${lines.length} lines`);
		assert.ok(r.contextCard.length <= RECON_MAX_CARD_CHARS, `${r.contextCard.length} chars`);
		assert.ok(lines.some((l) => /… \+\d+ more|truncated/.test(l)), "truncation is visible in the card");
		assert.ok(lines.length >= 38, `line budget is used, not wasted (${lines.length})`);
		// every scanned file keeps at least its header in the card (no single-file starvation)
		for (const f of r.files) assert.ok(lines.includes(f) || lines.some((l) => l.startsWith(`${f} (`)), `${f} represented`);
		assert.ok(r.files.length <= 12, `${r.files.length} files scanned`);
		assert.ok(!r.files.includes("src/huge.ts"));
		assert.ok(r.skipped.some((s) => s.path === "src/huge.ts" && s.reason === "too-large") || !r.files.includes("src/huge.ts"));
		const small = await runStructuralRecon({ cwd: dir, maxLines: 7 });
		assert.ok(small.contextCard.split("\n").length <= 7);
		// formatter honours the caps directly too
		const card = formatReconCard({ ...r, signatures: r.signatures.concat(r.signatures) }, 1000);
		assert.ok(card.length <= RECON_MAX_CARD_CHARS);
	});

	test("explicit targetPaths: >256 KB file is skipped as too-large", async () => {
		const dir = makeRepo({ "README.md": "x\n" });
		writeFiles(dir, { "src/huge.ts": `export const HUGE = 1;\n${"/".repeat(300 * 1024)}\n`, "src/ok.ts": "export const OK = 1;\n" });
		const r = await runStructuralRecon({ cwd: dir, targetPaths: ["src/huge.ts", "src/ok.ts"] });
		assert.deepEqual(r.files, ["src/ok.ts"]);
		assert.ok(r.skipped.some((s) => s.path === "src/huge.ts" && s.reason === "too-large"));
		assert.ok(!r.signatures.some((s) => s.name === "HUGE"));
	});

	test("ignores node_modules / .git and binaries", async () => {
		const dir = makeRepo({ "README.md": "x\n" });
		writeFiles(dir, {
			"node_modules/pkg/index.ts": "export const NM_SECRET = 1;\n",
			"src/node_modules/deep.ts": "export const NM_DEEP = 1;\n",
			"src/real.ts": "export const REAL = 1;\n",
			"src/bin.js": "export const X = 1;\0\0\0binary",
		});
		const r = await runStructuralRecon({ cwd: dir });
		assert.ok(r.dirtyPaths.some((p) => p.startsWith("node_modules/")), "node_modules is dirty (not gitignored) yet skipped");
		const names = r.signatures.map((s) => s.name);
		assert.ok(names.includes("REAL"));
		assert.ok(!names.includes("NM_SECRET") && !names.includes("NM_DEEP"), names.join(","));
		assert.ok(!names.includes("X"), "NUL-sniffed binary is skipped");
		assert.ok(r.skipped.some((s) => s.path === "src/bin.js" && s.reason === "binary"));
		const t = await runStructuralRecon({ cwd: dir, targetPaths: [".git/config", "node_modules/pkg/index.ts", "../outside.ts"] });
		assert.deepEqual(t.files, []);
		assert.ok(t.skipped.some((s) => s.path === ".git/config" && s.reason === "ignored-dir"));
		assert.ok(t.skipped.some((s) => s.path === "node_modules/pkg/index.ts" && s.reason === "ignored-dir"));
		assert.ok(t.skipped.some((s) => s.reason === "outside-root"));
	});

	test("refuses symlinks (file and directory) that escape the repository root", async () => {
		const outside = path.join(TMP, `outside-${++counter}`);
		writeFiles(outside, { "secret.ts": "export const LEAKED_SECRET = 'hunter2';\n", "dir/inner.ts": "export const LEAKED_DIR = 1;\n" });
		const dir = makeRepo({ "README.md": "x\n", "src/inside.ts": "export const INSIDE = 1;\n" });
		fs.symlinkSync(path.join(outside, "secret.ts"), path.join(dir, "src/leak.ts"));
		fs.symlinkSync(path.join(outside, "dir"), path.join(dir, "src/linkdir"));
		fs.symlinkSync("inside.ts", path.join(dir, "src/alias.ts")); // in-repo symlink is fine
		fs.writeFileSync(path.join(dir, "src/inside.ts"), "export const INSIDE = 2;\n");
		for (const r of [
			await runStructuralRecon({ cwd: dir }),
			await runStructuralRecon({ cwd: dir, targetPaths: ["src/leak.ts", "src/linkdir/inner.ts", "src/alias.ts"] }),
		]) {
			const names = r.signatures.map((s) => s.name);
			assert.ok(!names.includes("LEAKED_SECRET") && !names.includes("LEAKED_DIR"), names.join(","));
			assert.ok(!r.contextCard.includes("hunter2") && !r.contextCard.includes("LEAKED"));
			assert.ok(r.skipped.some((s) => s.path === "src/leak.ts" && s.reason === "symlink-escape"), JSON.stringify(r.skipped));
		}
		const t = await runStructuralRecon({ cwd: dir, targetPaths: ["src/linkdir/inner.ts", "src/alias.ts"] });
		assert.ok(t.skipped.some((s) => s.path === "src/linkdir/inner.ts" && s.reason === "symlink-escape"));
		assert.ok(t.signatures.some((s) => s.file === "src/alias.ts" && s.name === "INSIDE"));
		assert.equal(isInside("/a/b", "/a/b/c"), true);
		assert.equal(isInside("/a/b", "/a/bc"), false);
		assert.equal(isInside("/a/b", "/a/b/..foo"), true);
		assert.equal(isInside("/a/b", "/a"), false);
	});

	test("non-git directory and unborn repository are handled safely", async () => {
		const plain = path.join(TMP, `plain-${++counter}`);
		writeFiles(plain, { "src/x.ts": "export function plainFn() {}\n", "extensions/y.ts": "export class PlainK {}\n" });
		const r = await runStructuralRecon({ cwd: plain });
		assert.equal(r.isGit, false);
		assert.equal(r.head, "");
		assert.deepEqual(r.dirtyPaths, []);
		assert.ok(r.signatures.some((s) => s.name === "plainFn") && r.signatures.some((s) => s.name === "PlainK"));
		assert.match(r.contextCard, /not a git repository/);

		const unborn = makeRepo({ "src/u.ts": "export const U = 1;\n" }, { commit: false });
		const u = await runStructuralRecon({ cwd: unborn });
		assert.equal(u.isGit, true);
		assert.equal(u.head, "UNBORN");
		assert.equal(u.branch, "main");
		assert.deepEqual(u.changedPaths, []);
		assert.ok(u.dirtyPaths.includes("src/u.ts"));
		assert.ok(u.signatures.some((s) => s.name === "U"));

		const missing = await runStructuralRecon({ cwd: path.join(TMP, "does-not-exist") });
		assert.equal(missing.isGit, false);
		assert.deepEqual(missing.files, []);
	});

	test("subdir cwd uses the repository top level", async () => {
		const dir = makeRepo({ "README.md": "x\n", "src/deep/a.ts": "export const A = 1;\n" });
		fs.writeFileSync(path.join(dir, "src/deep/a.ts"), "export const A = 2;\n");
		const r = await runStructuralRecon({ cwd: path.join(dir, "src/deep") });
		assert.equal(fs.realpathSync(r.root), fs.realpathSync(dir));
		assert.deepEqual(r.files, ["src/deep/a.ts"]);
	});
});

// --- engine autoRecon -------------------------------------------------------------------------

class RecordingRunner implements AgentRunner {
	prompts: RunOptions[] = [];
	gate?: Promise<void>;
	reply: (o: RunOptions) => string;
	constructor(reply?: (o: RunOptions) => string) {
		this.reply = reply ?? (() => "Verdict: APPROVED");
	}
	async run(opts: RunOptions): Promise<RunnerResult> {
		this.prompts.push(opts);
		if (this.gate) {
			await Promise.race([
				this.gate,
				new Promise<void>((res) => {
					if (opts.signal?.aborted) res();
					opts.signal?.addEventListener("abort", () => res(), { once: true });
				}),
			]);
		}
		const aborted = !!opts.signal?.aborted;
		return {
			status: aborted ? "aborted" : "ok",
			text: aborted ? "" : this.reply(opts),
			telemetry: { turn: 1, activity: "done", inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
			stderrTail: "",
			exitCode: 0,
			signal: null,
			sessionFile: "/tmp/fake-session.jsonl",
		};
	}
}

const ansiTheme = {
	fg: (c: string, t: string) => `\x1b[38;5;${(c.length * 7) % 255}m${t}\x1b[39m`,
	bg: (_c: string, t: string) => `\x1b[48;5;236m${t}\x1b[49m`,
	bold: (t: string) => `\x1b[1m${t}\x1b[22m`,
};
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("FactoryEngine autoRecon seat", () => {
	test("shouldAutoRecon defaults", () => {
		assert.equal(shouldAutoRecon({}), true);
		assert.equal(shouldAutoRecon({ contextCard: "   " }), true);
		assert.equal(shouldAutoRecon({ contextCard: "card" }), false);
		assert.equal(shouldAutoRecon({ autoRecon: false }), false);
		assert.equal(shouldAutoRecon({ contextCard: "card", autoRecon: true }), false);
	});

	test("omitted contextCard → recon seat runs first, populates packet.contextCard + packet.json, reviewers get it", async () => {
		const dir = makeRepo({ "README.md": "x\n", "src/eng.ts": "export const E = 1;\n" });
		fs.writeFileSync(path.join(dir, "src/eng.ts"), "export function reconTarget() {}\n");
		const runner = new RecordingRunner();
		const phases: string[] = [];
		const e = new FactoryEngine({ runner, onState: (s) => phases.push(`${s.phase}:${s.seats[0].id}:${s.seats[0].status}`) }, { mode: "review_only", task: "VERBATIM-T", cwd: dir });
		const rs = e.state.seats[0];
		assert.equal(rs.id, RECON_SEAT_ID);
		assert.equal(rs.role, "recon");
		assert.equal(rs.label, "JIT Recon");
		assert.equal(rs.model, "local/ast-outline");
		assert.equal(e.state.phase, "recon");
		const res = await e.run();
		assert.equal(res.status, "verified", res.message);
		assert.equal(e.state.seats[0].status, "done");
		assert.equal(e.state.seats[0].epistemic, "Recon · verified");
		assert.match(e.packet.contextCard, /JIT recon · branch main/);
		assert.match(e.packet.contextCard, /L1 export function reconTarget\(\) \{\}/);
		const onDisk = JSON.parse(fs.readFileSync(path.join(e.store.dir, "packet.json"), "utf8")) as { contextCard: string };
		assert.equal(onDisk.contextCard, e.packet.contextCard);
		assert.equal(runner.prompts.length, 1);
		assert.ok(runner.prompts[0].prompt.includes("reconTarget") && runner.prompts[0].prompt.includes("VERBATIM-T"));
		assert.ok(phases.indexOf("recon:recon:working") >= 0 && phases.indexOf("recon:recon:working") < phases.findIndex((p) => p.startsWith("review:")), phases.join(" "));
		const ev = e.store.readEvents().map((x) => x.type);
		assert.ok(ev.indexOf("recon_end") > ev.indexOf("recon_start") && ev.indexOf("recon_end") < ev.indexOf("review_start"));
	});

	test("build_review: recon runs before the builder and the builder prompt carries the card", async () => {
		const dir = makeRepo({ "README.md": "x\n", "src/b.ts": "export const B = 1;\n" });
		fs.writeFileSync(path.join(dir, "src/b.ts"), "export const BUILD_RECON = 1;\n");
		const runner = new RecordingRunner();
		const e = new FactoryEngine({ runner }, { mode: "build_review", task: "t", cwd: dir, owns: ["src/"] });
		assert.deepEqual(e.state.seats.map((s) => s.role), ["recon", "builder", "gate", "reviewer"]);
		const res = await e.run();
		assert.equal(res.status, "verified", res.message);
		assert.ok(runner.prompts[0].prompt.includes("BUILD_RECON"));
	});

	test("explicit contextCard or autoRecon:false → no recon seat, card untouched", async () => {
		const dir = makeRepo();
		for (const input of [{ contextCard: "MY-CARD" }, { autoRecon: false }]) {
			const runner = new RecordingRunner();
			const e = new FactoryEngine({ runner }, { mode: "review_only", task: "t", cwd: dir, ...input });
			assert.ok(!e.state.seats.some((s) => s.role === "recon"));
			assert.equal(e.state.phase, "review");
			const res = await e.run();
			assert.equal(res.status, "verified", res.message);
			assert.equal(e.packet.contextCard, input.contextCard ?? "");
			assert.ok(!e.store.readEvents().some((x) => x.type === "recon_start"));
		}
	});

	test("widget renders [✓ JIT Recon] and fits every width 40..200 on every surface/view", async () => {
		const dir = makeRepo();
		const e = new FactoryEngine({ runner: new RecordingRunner() }, { mode: "review_only", task: "t", cwd: dir, lenses: ["correctness", "security"] });
		const pending = structuredClone(e.state);
		await e.run();
		const done = e.state;
		const drawer = renderFactoryWidget(done, 120, ansiTheme, { view: "drawer", now: done.startedAt + 5000 }).map(strip);
		assert.ok(drawer.some((l) => l.includes("[✓ JIT Recon]")), drawer.join("\n"));
		assert.ok(drawer.some((l) => /JIT Recon \[ast-outline\]/.test(l)), "recon seat row");
		const compact = renderFactoryWidget(done, 120, ansiTheme, { view: "compact", now: done.startedAt + 5000 }).map(strip);
		assert.ok(compact.some((l) => l.includes("[✓ JIT Recon]─┬▶[")), compact.join("\n"));
		const running = renderFactoryWidget(pending, 120, ansiTheme, { view: "compact", now: pending.startedAt + 5000 }).map(strip);
		assert.ok(running.some((l) => l.includes("[● JIT Recon]")), running.join("\n"));
		const surfaces: SurfaceMode[] = ["topbar", "topbar-rail", "rail", "clean", "shaded", "framed"];
		for (const st of [pending, done]) {
			for (const surface of surfaces) {
				for (const view of ["drawer", "compact"] as const) {
					for (let w = 40; w <= 200; w++) {
						const lines = renderFactoryWidget(st, w, ansiTheme, { surface, view, now: st.startedAt + 5000 });
						for (const l of lines) assert.ok(visibleWidth(l) <= w, `${surface}/${view}/${w}: ${JSON.stringify(strip(l))}`);
						assert.equal(lines[lines.length - 1], "");
					}
				}
			}
		}
	});
});

// --- withUiLock --------------------------------------------------------------------------------

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe("withUiLock (shared FIFO modal lock)", () => {
	test("installs on globalThis under Symbol.for('james.pi.extensions.ui-lock.v1')", async () => {
		await withUiLock(() => 1);
		assert.equal(UI_LOCK_KEY, Symbol.for("james.pi.extensions.ui-lock.v1"));
		const g = globalThis as unknown as Record<symbol, { withLock: unknown }>;
		assert.equal(typeof g[UI_LOCK_KEY]?.withLock, "function");
	});

	test("reuses a lock already installed by another extension", async () => {
		const g = globalThis as unknown as Record<symbol, unknown>;
		const saved = g[UI_LOCK_KEY];
		const calls: string[] = [];
		g[UI_LOCK_KEY] = {
			withLock: async <T>(fn: () => T | Promise<T>) => {
				calls.push("foreign");
				return fn();
			},
		};
		try {
			assert.equal(await withUiLock(() => 7), 7);
			assert.deepEqual(calls, ["foreign"]);
		} finally {
			g[UI_LOCK_KEY] = saved;
		}
	});

	test("FIFO serialization across concurrent callers (no overlap)", async () => {
		const log: string[] = [];
		let active = 0;
		const job = (name: string, ms: number) =>
			withUiLock(async () => {
				active++;
				assert.equal(active, 1, "modals never overlap");
				log.push(`start ${name}`);
				await tick(ms);
				log.push(`end ${name}`);
				active--;
				return name;
			});
		const results = await Promise.all([job("a", 30), job("b", 1), job("c", 10)]);
		assert.deepEqual(results, ["a", "b", "c"]);
		assert.deepEqual(log, ["start a", "end a", "start b", "end b", "start c", "end c"]);
	});

	test("a throwing modal does not poison subsequent waiters", async () => {
		const p1 = withUiLock(async () => {
			await tick(5);
			throw new Error("boom");
		});
		const p2 = withUiLock(() => "second");
		const p3 = withUiLock(() => {
			throw new Error("sync boom");
		});
		const p4 = withUiLock(async () => "fourth");
		await assert.rejects(p1, /boom/);
		assert.equal(await p2, "second");
		await assert.rejects(p3, /sync boom/);
		assert.equal(await p4, "fourth");
	});

	test("AbortSignal cancels a queued caller promptly; its fn never runs; the queue continues", async () => {
		let release!: () => void;
		const holder = withUiLock(() => new Promise<void>((r) => (release = r)));
		const ac = new AbortController();
		let bRan = false;
		const b = withUiLock(() => {
			bRan = true;
		}, { signal: ac.signal });
		let cRan = false;
		const c = withUiLock(() => {
			cRan = true;
			return "c";
		});
		await tick(5);
		ac.abort();
		const t0 = Date.now();
		await assert.rejects(b, (err: Error) => err.name === "AbortError");
		assert.ok(Date.now() - t0 < 100, "rejected while still queued");
		assert.equal(cRan, false, "c still waits for the holder");
		release();
		await holder;
		assert.equal(await c, "c");
		assert.equal(bRan, false);
		// pre-aborted signal rejects immediately without running
		const pre = new AbortController();
		pre.abort();
		let preRan = false;
		await assert.rejects(withUiLock(() => (preRan = true), { signal: pre.signal }), (err: Error) => err.name === "AbortError");
		await withUiLock(() => {});
		assert.equal(preRan, false);
	});
});

// --- launcher ------------------------------------------------------------------------------------

interface ScriptedUi {
	selects: Array<{ title: string; options: string[] }>;
	inputs: Array<{ title: string; placeholder?: string }>;
	notes: Array<{ msg: string; type?: string }>;
	select: (title: string, options: string[]) => Promise<string | undefined>;
	input: (title: string, placeholder?: string) => Promise<string | undefined>;
	notify: (msg: string, type?: string) => void;
	setWidget: () => void;
}

/** answers: a queue of select picks (string = exact option or index) and input replies. */
function scriptedUi(selectAnswers: Array<string | number | undefined>, inputAnswers: Array<string | undefined> = []): ScriptedUi {
	const ui: ScriptedUi = {
		selects: [],
		inputs: [],
		notes: [],
		async select(title, options) {
			ui.selects.push({ title, options });
			if (selectAnswers.length === 0) throw new Error(`unexpected select: ${title}`);
			const a = selectAnswers.shift();
			if (a === undefined) return undefined;
			return typeof a === "number" ? options[a] : options.find((o) => o === a || o.startsWith(a));
		},
		async input(title, placeholder) {
			ui.inputs.push({ title, placeholder });
			if (inputAnswers.length === 0) throw new Error(`unexpected input: ${title}`);
			return inputAnswers.shift();
		},
		notify(msg, type) {
			ui.notes.push({ msg, type });
		},
		setWidget() {},
	};
	return ui;
}

function launchRepo(dirty: Record<string, string>): string {
	const dir = makeRepo({ "README.md": "x\n", "package.json": JSON.stringify({ scripts: { test: "node -e 0" } }) });
	writeFiles(dir, dirty);
	return dir;
}

describe("alignAndBuildRunInput (D5:hybrid)", () => {
	test("non-TUI modes return structured unavailable without opening any modal", async () => {
		for (const mode of ["rpc", "json", "print"]) {
			const ui = scriptedUi([]);
			const r = await alignAndBuildRunInput({ mode, hasUI: mode === "rpc", cwd: TMP, ui });
			assert.deepEqual(r, { kind: "unavailable", reason: UNAVAILABLE_REASON });
			assert.equal(ui.selects.length, 0);
		}
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: false, cwd: TMP, ui: scriptedUi([]) });
		assert.equal(r.kind, "unavailable");
	});

	test("inference: lenses and default check command", () => {
		assert.deepEqual(inferLenses(["README.md"]), ["correctness"]);
		assert.deepEqual(inferLenses(["a.ts", "b.ts"]), ["correctness", "security"]);
		assert.deepEqual(inferLenses(["extensions/pi-factory/runners/pi-rpc.ts"]), ["correctness", "security"]);
		assert.deepEqual(inferLenses(["scripts/check.sh"]), ["correctness", "security"]);
		assert.equal(inferCheckCommand(ROOT), "./scripts/check.sh");
		const npm = launchRepo({});
		assert.equal(inferCheckCommand(npm), "npm test");
		writeFiles(npm, { "scripts/check.sh": "#!/bin/sh\nexit 0\n" });
		assert.equal(inferCheckCommand(npm), "npm test", "non-executable check.sh is ignored");
		fs.chmodSync(path.join(npm, "scripts/check.sh"), 0o755);
		assert.equal(inferCheckCommand(npm), "./scripts/check.sh");
		assert.equal(inferCheckCommand(path.join(TMP, "nothing-here")), undefined);
	});

	test("1-key Enter launches the inferred plan (recon card, inferred lenses, autoRecon off)", async () => {
		const dir = launchRepo({ "src/one.ts": "export const ONE = 1;\n", "src/two.ts": "export const TWO = 2;\n" });
		const ui = scriptedUi([LAUNCH_OPTION]);
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui });
		assert.equal(r.kind, "launch");
		if (r.kind !== "launch") return;
		assert.deepEqual(ui.selects[0].options, [...LAUNCHER_OPTIONS]);
		assert.equal(ui.selects[0].options[0], "Launch inferred plan (Recommended)");
		assert.match(ui.selects[0].title, /Review report-only · 2 dirty file\(s\)/);
		assert.equal(r.input.mode, "review_only");
		assert.deepEqual(r.input.lenses, ["correctness", "security"]);
		assert.equal(r.input.autoRecon, false);
		assert.match(r.input.contextCard ?? "", /JIT recon/);
		assert.ok((r.input.contextCard ?? "").includes("ONE"));
		assert.equal(r.input.cwd, dir);
		assert.equal(ui.inputs.length, 0, "no further prompts for the recommended path");
	});

	test("customise: lens preset + custom watch-out appended verbatim to task and card", async () => {
		const dir = launchRepo({ "src/one.ts": "export const ONE = 1;\n" });
		const watch = "  watch the  RACE in session_shutdown  ";
		const ui = scriptedUi([CUSTOMISE_OPTION, "3-Lens: Correctness + Security + Simplicity/UX"], [watch]);
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui }, { seed: { task: "Original TASK verbatim" } });
		assert.equal(r.kind, "launch");
		if (r.kind !== "launch") return;
		assert.deepEqual(ui.selects[1].options, ["Correctness only", "Correctness + Security", "3-Lens: Correctness + Security + Simplicity/UX"]);
		assert.deepEqual(r.input.lenses, ["correctness", "security", "simplicity"]);
		assert.ok(r.input.task.startsWith("Original TASK verbatim"));
		assert.ok(r.input.task.includes(watch), "watch-out is verbatim (whitespace preserved)");
		assert.ok((r.input.contextCard ?? "").includes(watch));
	});

	test("switch mode → build_review prompts for owns, check and (missing) task", async () => {
		const dir = launchRepo({ "src/one.ts": "export const ONE = 1;\n" });
		const ui = scriptedUi([SWITCH_MODE_OPTION], ["src/, tests/", "", "Build THE thing"]);
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui });
		assert.equal(r.kind, "launch");
		if (r.kind !== "launch") return;
		assert.equal(r.input.mode, "build_review");
		assert.deepEqual(r.input.owns, ["src/", "tests/"]);
		assert.equal(r.input.checkCommand, "npm test", "empty reply keeps the inferred default");
		assert.equal(ui.inputs[1].placeholder, "npm test");
		assert.equal(r.input.task, "Build THE thing");
		// and back: seeded build_review → switch → review_only
		const ui2 = scriptedUi([SWITCH_MODE_OPTION]);
		const r2 = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: ui2 }, { seed: { mode: "build_review", task: "x" } });
		assert.equal(r2.kind === "launch" && r2.input.mode, "review_only");
	});

	test("Stay Solo, Esc and abort all return solo", async () => {
		const dir = launchRepo({});
		assert.equal((await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: scriptedUi([SOLO_OPTION]) })).kind, "solo");
		assert.equal((await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: scriptedUi([undefined]) })).kind, "solo");
		assert.equal((await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: scriptedUi([CUSTOMISE_OPTION, undefined]) })).kind, "solo");
		// build with no task and an empty reply → solo
		assert.equal((await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: scriptedUi([LAUNCH_OPTION], [""]) }, { seed: { mode: "build_review" } })).kind, "solo");
		// aborted while queued behind another modal
		let release!: () => void;
		const holder = withUiLock(() => new Promise<void>((r) => (release = r)));
		const ac = new AbortController();
		const ui = scriptedUi([LAUNCH_OPTION]);
		const p = alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui }, { signal: ac.signal });
		await tick(50);
		ac.abort();
		const r = await p;
		assert.equal(r.kind, "solo");
		assert.equal(ui.selects.length, 0, "modal never opened");
		release();
		await holder;
	});

	test("the guided select runs under the shared UI lock", async () => {
		const dir = launchRepo({});
		let release!: () => void;
		const holder = withUiLock(() => new Promise<void>((r) => (release = r)));
		const ui = scriptedUi([LAUNCH_OPTION]);
		const p = alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui });
		await tick(100);
		assert.equal(ui.selects.length, 0, "waits for the other extension's modal");
		release();
		await holder;
		assert.equal((await p).kind, "launch");
		assert.equal(ui.selects.length, 1);
	});
});

// --- extension entry: factory_propose + /factory -------------------------------------------------

type ToolResult = { content: Array<{ text: string }>; details: Record<string, unknown> };
type Tool = { name: string; parameters: { properties: Record<string, unknown>; required?: string[] }; execute: (...a: unknown[]) => Promise<ToolResult> };

function harness(runner: AgentRunner, opts: { mode?: string; cwd?: string; selects?: Array<string | number | undefined>; inputs?: Array<string | undefined> } = {}) {
	const tools = new Map<string, Tool>();
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void>; getArgumentCompletions: (p: string) => Array<{ value: string }> | null }>();
	const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => unknown>>();
	const sent: Array<{ msg: { content: string; customType: string; details?: unknown }; opts: unknown }> = [];
	const ui = scriptedUi(opts.selects ?? [], opts.inputs ?? []);
	const pi = {
		registerTool: (t: Tool) => tools.set(t.name, t),
		registerCommand: (n: string, o: never) => commands.set(n, o),
		registerShortcut: () => {},
		on: (ev: string, h: (e: unknown, ctx: unknown) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), h]),
		sendMessage: (msg: { content: string; customType: string }, o: unknown) => sent.push({ msg, opts: o }),
	};
	const ctx = { mode: opts.mode ?? "tui", hasUI: true, cwd: opts.cwd ?? TMP, ui };
	piFactory(pi as never, { runner, runsRoot: path.join(TMP, "runs") });
	for (const h of handlers.get("session_start") ?? []) h({ type: "session_start" }, ctx);
	const waitSent = async (n = 1) => {
		const t0 = Date.now();
		while (sent.length < n && Date.now() - t0 < 10_000) await tick(20);
		assert.ok(sent.length >= n, "completion steer message arrived");
	};
	const shutdown = () => {
		for (const h of handlers.get("session_shutdown") ?? []) h({ type: "session_shutdown" }, ctx);
	};
	const command = (args: string) => (commands.get("factory") as { handler: (a: string, c: unknown) => Promise<void> }).handler(args, ctx);
	const propose = (params: Record<string, unknown>, signal?: AbortSignal) => (tools.get("factory_propose") as Tool).execute("id", params, signal, undefined, ctx);
	return { tools, commands, sent, ui, ctx, waitSent, shutdown, command, propose };
}

describe("factory_propose tool", () => {
	test("registered with the contract's parameters", () => {
		const h = harness(new RecordingRunner());
		const t = h.tools.get("factory_propose");
		assert.ok(t);
		const props = Object.keys(t.parameters.properties).sort();
		assert.deepEqual(props, ["builderModel", "checkCommand", "estimatedTax", "lenses", "maxRepairs", "owns", "reason", "recommendedRecipe", "task"].sort());
		assert.deepEqual([...(t.parameters.required ?? [])].sort(), ["estimatedTax", "reason", "recommendedRecipe", "task"]);
		h.shutdown();
	});

	test("solo returns immediately without opening a modal", async () => {
		const runner = new RecordingRunner();
		const h = harness(runner);
		const r = await h.propose({ recommendedRecipe: "solo", task: "rename a var", reason: "tiny sequential edit", estimatedTax: "0x" });
		assert.deepEqual(r.details, { decision: "solo", reason: "tiny sequential edit" });
		assert.match(r.content[0].text, /staying solo/);
		assert.equal(h.ui.selects.length, 0);
		assert.equal(runner.prompts.length, 0);
		h.shutdown();
	});

	test("TUI 1-key launch → background run, verbatim task, steer message on completion", async () => {
		const dir = launchRepo({ "src/one.ts": "export const ONE = 1;\n" });
		const runner = new RecordingRunner();
		const h = harness(runner, { cwd: dir, selects: [LAUNCH_OPTION] });
		const task = "Review   my change EXACTLY as typed — no paraphrase";
		const r = await h.propose({ recommendedRecipe: "review_only", task, reason: "security-sensitive diff", estimatedTax: "~2.1x tokens, 2 parallel read-only lenses", lenses: ["correctness", "security"] });
		assert.equal(r.details.decision, "launched", r.content[0].text);
		assert.equal(typeof r.details.runId, "string");
		assert.ok(typeof r.details.runDir === "string" && fs.existsSync(r.details.runDir as string));
		assert.match(h.ui.selects[0].title, /Coordination tax: ~2\.1x tokens/);
		assert.match(h.ui.selects[0].title, /Why: security-sensitive diff/);
		await h.waitSent();
		assert.equal(h.sent[0].msg.customType, "pi-factory");
		assert.match(h.sent[0].msg.content, /VERIFIED/);
		assert.deepEqual(h.sent[0].opts, { triggerTurn: true, deliverAs: "steer" });
		assert.equal(runner.prompts.length, 2, "two lenses");
		for (const p of runner.prompts) {
			assert.ok(p.prompt.includes(task), "task passed verbatim");
			assert.ok(p.prompt.includes("JIT recon"), "recon card frozen into the packet");
		}
		h.shutdown();
	});

	test("custom watch-out focus is injected verbatim into every seat prompt", async () => {
		const dir = launchRepo({ "src/one.ts": "export const ONE = 1;\n" });
		const runner = new RecordingRunner();
		const h = harness(runner, { cwd: dir, selects: [CUSTOMISE_OPTION, "Correctness only"], inputs: ["WATCH-OUT: unbounded retry loop"] });
		const r = await h.propose({ recommendedRecipe: "review_only", task: "check it", reason: "r", estimatedTax: "~1.5x" });
		assert.equal(r.details.decision, "launched");
		await h.waitSent();
		assert.equal(runner.prompts.length, 1);
		assert.ok(runner.prompts[0].prompt.includes("WATCH-OUT: unbounded retry loop"));
		h.shutdown();
	});

	test("user picks Stay Solo (or Esc) → decision solo, nothing spawned", async () => {
		const runner = new RecordingRunner();
		for (const pick of [SOLO_OPTION, undefined]) {
			const h = harness(runner, { cwd: launchRepo({}), selects: [pick] });
			const r = await h.propose({ recommendedRecipe: "build_review", task: "t", reason: "r", estimatedTax: "~4x" });
			assert.equal(r.details.decision, "solo");
			h.shutdown();
		}
		assert.equal(runner.prompts.length, 0);
	});

	test("non-TUI → structured unavailable, no run started", async () => {
		const runner = new RecordingRunner();
		const h = harness(runner, { mode: "rpc", cwd: launchRepo({}) });
		const r = await h.propose({ recommendedRecipe: "review_only", task: "t", reason: "r", estimatedTax: "~2x" });
		assert.equal(r.details.decision, "unavailable");
		assert.equal(r.details.reason, UNAVAILABLE_REASON);
		assert.equal(h.ui.selects.length, 0);
		assert.equal(runner.prompts.length, 0);
		h.shutdown();
	});

	test("busy while a run is active", async () => {
		const runner = new RecordingRunner();
		let open!: () => void;
		runner.gate = new Promise<void>((r) => (open = r));
		const dir = launchRepo({});
		const h = harness(runner, { cwd: dir, selects: [LAUNCH_OPTION] });
		const r1 = await h.propose({ recommendedRecipe: "review_only", task: "first", reason: "r", estimatedTax: "x" });
		assert.equal(r1.details.decision, "launched");
		const r2 = await h.propose({ recommendedRecipe: "review_only", task: "second", reason: "r", estimatedTax: "x" });
		assert.equal(r2.details.decision, "busy");
		assert.match(r2.content[0].text, /already active/);
		assert.equal(h.ui.selects.length, 1, "no modal while busy");
		open();
		await h.waitSent();
		h.shutdown();
	});
});

describe("/factory launch | review | build", () => {
	test("argument completions cover every subcommand", () => {
		const h = harness(new RecordingRunner());
		const c = h.commands.get("factory");
		assert.ok(c);
		const all = (c.getArgumentCompletions("") ?? []).map((x) => x.value);
		for (const s of ["launch", "review", "build", "status", "clear", "abort", "surface topbar", "surface framed"]) assert.ok(all.includes(s), s);
		assert.deepEqual((c.getArgumentCompletions("bu") ?? []).map((x) => x.value), ["build"]);
		assert.deepEqual((c.getArgumentCompletions("surface f") ?? []).map((x) => x.value), ["surface framed"]);
		h.shutdown();
	});

	test("/factory launch → quick launcher → 1-key launch", async () => {
		const runner = new RecordingRunner();
		const h = harness(runner, { cwd: launchRepo({ "README.md": "changed\n" }), selects: [LAUNCH_OPTION] });
		await h.command("launch");
		assert.equal(h.ui.selects.length, 1);
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /started in the background \(review_only/);
		await h.waitSent();
		assert.deepEqual(runner.prompts.map((p) => p.readOnly), [true]);
		h.shutdown();
	});

	test("/factory review <notes> pre-seeds review_only with verbatim notes", async () => {
		const runner = new RecordingRunner();
		const h = harness(runner, { cwd: launchRepo({ "src/a.ts": "export const A = 1;\n" }), selects: [LAUNCH_OPTION] });
		await h.command("review  focus on   the RACE  please");
		assert.match(h.ui.selects[0].title, /Review report-only/);
		await h.waitSent();
		assert.ok(runner.prompts[0].prompt.includes("focus on   the RACE  please"), "notes verbatim");
		h.shutdown();
	});

	test("/factory build with empty notes prompts for the task, then launches build_review", async () => {
		const runner = new RecordingRunner();
		const dir = launchRepo({});
		const h = harness(runner, { cwd: dir, selects: [LAUNCH_OPTION], inputs: ["Add the WIDGET feature"] });
		await h.command("build");
		assert.match(h.ui.selects[0].title, /Build ⇄ Repair/);
		assert.equal(h.ui.inputs.length, 1);
		await h.waitSent();
		const roles = runner.prompts.map((p) => (p.readOnly ? "reviewer" : "builder"));
		assert.deepEqual(roles, ["builder", "reviewer"]);
		assert.ok(runner.prompts[0].prompt.includes("Add the WIDGET feature"));
		assert.ok(runner.prompts[0].prompt.includes("`npm test`"), "inferred check command");
		h.shutdown();
	});

	test("/factory build <notes> uses notes verbatim without prompting", async () => {
		const runner = new RecordingRunner();
		const h = harness(runner, { cwd: launchRepo({}), selects: [LAUNCH_OPTION] });
		await h.command("build Implement X — exactly");
		assert.equal(h.ui.inputs.length, 0);
		await h.waitSent();
		assert.ok(runner.prompts[0].prompt.includes("Implement X — exactly"));
		h.shutdown();
	});

	test("bare /factory shows status while running; /factory launch reports busy; Solo is a no-op", async () => {
		const runner = new RecordingRunner();
		let open!: () => void;
		runner.gate = new Promise<void>((r) => (open = r));
		const h = harness(runner, { cwd: launchRepo({}), selects: [SOLO_OPTION, LAUNCH_OPTION] });
		await h.command("");
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /staying solo/);
		assert.equal(runner.prompts.length, 0);
		await h.command("");
		assert.equal(h.ui.selects.length, 2, "bare /factory opens the launcher when idle");
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /started in the background/);
		await h.command("");
		assert.equal(h.ui.selects.length, 2, "no launcher while a run is active");
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /pi-factory review_only run .*: RUNNING/);
		await h.command("launch");
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /already active/);
		await h.command("review x");
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /already active/);
		assert.equal(h.ui.selects.length, 2);
		open();
		await h.waitSent();
		await h.command("status");
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /VERIFIED/);
		await h.command("bogus");
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /Usage: \/factory \[launch\|review/);
		h.shutdown();
	});

	test("non-TUI /factory launch notifies that interactive TUI is required", async () => {
		const h = harness(new RecordingRunner(), { mode: "print", cwd: launchRepo({}) });
		await h.command("launch");
		assert.match(h.ui.notes[h.ui.notes.length - 1].msg, /Interactive TUI required/);
		h.shutdown();
	});

	test("factory_run gains autoRecon; omitted contextCard builds a recon card", async () => {
		const runner = new RecordingRunner();
		const dir = launchRepo({ "src/r.ts": "export const RUN_RECON = 1;\n" });
		const h = harness(runner, { cwd: dir });
		const run = h.tools.get("factory_run") as Tool;
		assert.ok("autoRecon" in run.parameters.properties);
		const r = await run.execute("id", { mode: "review_only", task: "t", cwd: dir, background: false }, undefined, undefined, h.ctx);
		assert.equal(r.details.status, "verified");
		assert.match(runner.prompts[0].prompt, /## Context card \(verbatim\)\nJIT recon · branch main[\s\S]*L1 export const RUN_RECON = 1;/);
		const r2 = await run.execute("id", { mode: "review_only", task: "t", cwd: dir, background: false, autoRecon: false }, undefined, undefined, h.ctx);
		assert.equal(r2.details.status, "verified");
		assert.match(runner.prompts[1].prompt, /## Context card \(verbatim\)\n\(none\)/);
		assert.ok(!runner.prompts[1].prompt.includes("JIT recon"));
		h.shutdown();
	});
});

// --- skill + prompt templates -----------------------------------------------------------------------

function frontmatter(file: string): { fm: Record<string, string>; body: string } {
	const text = fs.readFileSync(file, "utf8");
	const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
	assert.ok(m, `${file} has YAML frontmatter`);
	const fm: Record<string, string> = {};
	for (const line of m[1].split("\n")) {
		const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
		assert.ok(kv, `${file}: simple key: value frontmatter line: ${line}`);
		fm[kv[1]] = kv[2].replace(/^"(.*)"$/, "$1");
	}
	return { fm, body: m[2] };
}

describe("skills/factory/SKILL.md + prompts", () => {
	test("SKILL.md frontmatter + 7-pattern flowchart, verbatim rule, propose vs run", () => {
		const { fm, body } = frontmatter(path.join(ROOT, "skills/factory/SKILL.md"));
		assert.equal(fm.name, "factory");
		assert.ok(fm.description && fm.description.length > 40 && fm.description.length <= 1024);
		for (const needle of ["STAY SOLO", "45%", "review_only", "build_review", "council", "parallel_lanes", "Pattern 6", "verbatim", "factory_propose", "factory_run", "estimatedTax", "recommendedRecipe"]) {
			assert.ok(body.includes(needle), `SKILL.md mentions ${needle}`);
		}
		for (let i = 1; i <= 7; i++) assert.match(body, new RegExp(`^${i}\\. `, "m"), `flowchart step ${i}`);
		assert.match(body, /[Nn]ever paraphrase/);
	});

	test("prompt templates: description frontmatter, verbatim args, invoke factory_run", () => {
		for (const [name, mode] of [
			["factory-review.md", "review_only"],
			["factory-build.md", "build_review"],
		] as const) {
			const { fm, body } = frontmatter(path.join(ROOT, "prompts", name));
			assert.ok(fm.description && fm.description.length > 10, `${name} description`);
			assert.ok(body.includes("$ARGUMENTS"), `${name} passes the user's words`);
			assert.ok(body.includes("factory_run") && body.includes(mode), `${name} invokes factory_run ${mode}`);
			assert.match(body, /VERBATIM/);
			assert.match(body, /git status/);
		}
		const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { pi: { skills: string[]; prompts: string[] } };
		assert.ok(
			pkg.pi.skills.includes("./skills/factory") &&
				pkg.pi.skills.includes("./skills/mockup") &&
				!pkg.pi.skills.includes("./skills") &&
				!pkg.pi.skills.includes("./skills/pi-factory-agy") &&
				pkg.pi.prompts.includes("./prompts/*.md"),
			"package manifest ships Pi skills (isolated from agy skill) + prompts",
		);
	});
});

// =====================================================================================================
// Repair round 2 — one discriminating regression per invariant class
// =====================================================================================================

describe("R2-1 review scope == the comparison the user confirmed", () => {
	function twoCommitRepo(): string {
		const dir = launchRepo({});
		writeFiles(dir, { "src/feature.ts": "export function confirmedChange() {\n\treturn 'PATCH-MARKER-42';\n}\n" });
		commitAll(dir, "feature");
		return dir;
	}

	test("launcher on a clean two-commit repo → reviewer prompt contains the actual HEAD~1..HEAD patch", async () => {
		const dir = twoCommitRepo();
		const runner = new RecordingRunner();
		const h = harness(runner, { cwd: dir, selects: [LAUNCH_OPTION] });
		await h.command("launch");
		assert.match(h.ui.selects[0].title, /1 file\(s\) in HEAD~1\.\.HEAD/);
		await h.waitSent();
		const p = runner.prompts[0].prompt;
		assert.ok(p.includes("+\treturn 'PATCH-MARKER-42';"), `reviewer saw the confirmed patch:\n${p.slice(-1500)}`);
		assert.match(p, /Review base: [0-9a-f]{40}/);
		h.shutdown();
	});

	test("engine autoRecon on a clean tree reviews HEAD~1..HEAD too; dirty trees still review HEAD → worktree", async () => {
		const dir = twoCommitRepo();
		const runner = new RecordingRunner();
		const e = new FactoryEngine({ runner }, { mode: "review_only", task: "t", cwd: dir });
		const res = await e.run();
		assert.equal(res.status, "verified", res.message);
		assert.equal(e.packet.reviewBase, sh(dir, "git", ["rev-parse", "HEAD~1"]).trim());
		assert.ok(runner.prompts[0].prompt.includes("PATCH-MARKER-42"));
		assert.equal(JSON.parse(fs.readFileSync(path.join(e.store.dir, "packet.json"), "utf8")).reviewBase, e.packet.reviewBase);

		fs.writeFileSync(path.join(dir, "README.md"), "dirty-only\n");
		const r2 = new RecordingRunner();
		const e2 = new FactoryEngine({ runner: r2 }, { mode: "review_only", task: "t", cwd: dir });
		await e2.run();
		assert.equal(e2.packet.reviewBase, undefined);
		assert.ok(!r2.prompts[0].prompt.includes("+\treturn 'PATCH-MARKER-42';"), "dirty review is HEAD → worktree only");
		assert.ok(r2.prompts[0].prompt.includes("+dirty-only"));
	});

	test("an invalid reviewBase fails closed (needs_you), never silently reviews an empty diff", async () => {
		const dir = twoCommitRepo();
		for (const bad of ["--output=/tmp/x", "deadbeef".repeat(5)]) {
			const runner = new RecordingRunner();
			const res = await new FactoryEngine({ runner }, { mode: "review_only", task: "t", cwd: dir, contextCard: "c", reviewBase: bad }).run();
			assert.notEqual(res.status, "verified");
			assert.equal(runner.prompts.length, 0);
		}
	});
});

describe("R2-2 Esc (undefined) in ANY launcher dialog never launches", () => {
	test("every dialog position: undefined → solo; '' is a deliberate submission", async () => {
		const dir = launchRepo({ "src/a.ts": "export const A = 1;\n" });
		const cases: Array<{ name: string; seed?: Record<string, unknown>; selects: Array<string | undefined>; inputs: Array<string | undefined> }> = [
			{ name: "main select", selects: [undefined], inputs: [] },
			{ name: "lens preset", selects: [CUSTOMISE_OPTION, undefined], inputs: [] },
			{ name: "watch-out input", selects: [CUSTOMISE_OPTION, "Correctness only"], inputs: [undefined] },
			{ name: "owns input", selects: [SWITCH_MODE_OPTION], inputs: [undefined] },
			{ name: "check input", selects: [SWITCH_MODE_OPTION], inputs: ["src/", undefined] },
			{ name: "build task input", selects: [SWITCH_MODE_OPTION], inputs: ["src/", "npm test", undefined] },
			{ name: "build task input (seeded build)", seed: { mode: "build_review" }, selects: [LAUNCH_OPTION], inputs: [undefined] },
		];
		for (const c of cases) {
			const ui = scriptedUi([...c.selects], [...c.inputs]);
			const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui }, { seed: c.seed });
			assert.deepEqual(r, { kind: "solo", reason: "cancelled" }, c.name);
		}
		// '' in the watch-out prompt = launch without a watch-out
		const ui = scriptedUi([CUSTOMISE_OPTION, "Correctness only"], [""]);
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui });
		assert.equal(r.kind, "launch");
		assert.equal(r.kind === "launch" && r.watchOut, undefined);
	});

	test("factory_propose: Esc in the watch-out prompt → decision solo, nothing spawned", async () => {
		const runner = new RecordingRunner();
		const h = harness(runner, { cwd: launchRepo({}), selects: [CUSTOMISE_OPTION, "Correctness only"], inputs: [undefined] });
		const r = await h.propose({ recommendedRecipe: "review_only", task: "t", reason: "r", estimatedTax: "x" });
		assert.equal(r.details.decision, "solo");
		await tick(50);
		assert.equal(runner.prompts.length, 0);
		h.shutdown();
	});
});

describe("R2-3 recon is linear and its durationMs covers the whole call", () => {
	test("formatReconCard on 12 × ~250 KB signature-dense files is fast", () => {
		const signatures: ReconSignature[] = [];
		for (let f = 0; f < 12; f++) {
			for (let i = 0; i < 500; i++) signatures.push({ file: `src/f${f}.ts`, line: i + 1, kind: "export const", name: `v${i}`, text: `export const v${i} = 1;` });
		}
		// Far more than any capped input: 60k signatures still formats quickly.
		const huge = Array.from({ length: 10 }, () => signatures).flat();
		const t0 = performance.now();
		const card = formatReconCard({ isGit: true, root: "/r", branch: "main", head: "abc", dirtyPaths: [], changedPaths: [], files: [], skipped: [], signatures: huge, durationMs: 0 }, 40);
		const ms = performance.now() - t0;
		assert.ok(ms < 250, `formatting took ${ms.toFixed(1)}ms`);
		assert.ok(card.split("\n").length <= 40 && card.length <= RECON_MAX_CARD_CHARS);
		// huge maxLines stays linear and still honours the char cap
		const t1 = performance.now();
		const big = formatReconCard({ isGit: true, root: "/r", head: "abc", dirtyPaths: [], changedPaths: [], files: [], skipped: [], signatures: huge, durationMs: 0 }, 1e9);
		assert.ok(performance.now() - t1 < 250);
		assert.ok(big.length <= RECON_MAX_CARD_CHARS);
		assert.match(big, /truncated/);
	});

	test("end-to-end wall time < 1s on 12 max-size dense files, and durationMs ≥ measured formatting", async () => {
		const files: Record<string, string> = { "README.md": "x\n" };
		const dir = makeRepo(files);
		const line = (i: number) => `export const v_${i} = ${i};\n`;
		let body = "";
		for (let i = 0; body.length < 250 * 1024; i++) body += line(i);
		for (let f = 0; f < 12; f++) fs.writeFileSync(path.join(dir, `f${f}.ts`), body);
		const t0 = Date.now();
		const r = await runStructuralRecon({ cwd: dir });
		const wall = Date.now() - t0;
		assert.equal(r.files.length, 12);
		assert.ok(wall < 1000, `recon wall time ${wall}ms`);
		assert.ok(r.durationMs <= wall + 1 && r.durationMs >= wall - 50, `durationMs ${r.durationMs} ≈ wall ${wall}`);
		assert.ok(r.contextCard.split("\n").length <= 40);
	});
});

describe("R2-4 recon containment is enforced on the OPENED handle", () => {
	test("parent directory swapped to an outside symlink between check and open → skipped, never read", async () => {
		const outside = path.join(TMP, `race-outside-${++counter}`);
		writeFiles(outside, { "a.ts": "export const RACE_LEAKED = 'hunter2';\n" });
		const dir = makeRepo({ "README.md": "x\n", "sub/a.ts": "export const SAFE = 1;\n" });
		fs.writeFileSync(path.join(dir, "sub/a.ts"), "export const SAFE = 2;\n");
		const { reconTestHooks } = await import("../extensions/pi-factory/recon.ts");
		const sub = path.join(dir, "sub");
		reconTestHooks.beforeOpen = (abs) => {
			if (!abs.endsWith(`${path.sep}sub${path.sep}a.ts`)) return;
			fs.renameSync(sub, `${sub}.moved`);
			fs.symlinkSync(outside, sub); // the validated pathname now resolves outside the root
		};
		try {
			const r = await runStructuralRecon({ cwd: dir, targetPaths: ["sub/a.ts"] });
			assert.ok(!r.signatures.some((s) => s.name === "RACE_LEAKED"), JSON.stringify(r.signatures));
			assert.ok(!r.contextCard.includes("hunter2"));
			assert.deepEqual(r.files, []);
			assert.ok(r.skipped.some((s) => s.path === "sub/a.ts" && s.reason === "symlink-escape"), JSON.stringify(r.skipped));
		} finally {
			reconTestHooks.beforeOpen = undefined;
		}
	});

	test("file swapped for a hardlink-free different inode between check and open is rejected", async () => {
		const outside = path.join(TMP, `race-outside-${++counter}`);
		writeFiles(outside, { "a.ts": "export const SWAP_LEAKED = 1;\n" });
		const dir = makeRepo({ "README.md": "x\n", "sub/a.ts": "export const SAFE = 1;\n" });
		const { reconTestHooks } = await import("../extensions/pi-factory/recon.ts");
		const sub = path.join(dir, "sub");
		// Swap the parent out, let open() follow it, then swap it back so a naive post-open path check passes.
		reconTestHooks.beforeOpen = (abs) => {
			if (!abs.endsWith(`${path.sep}sub${path.sep}a.ts`)) return;
			fs.renameSync(sub, `${sub}.moved`);
			fs.symlinkSync(outside, sub);
			setImmediate(() => {
				try {
					fs.unlinkSync(sub);
					fs.renameSync(`${sub}.moved`, sub);
				} catch {
					// ignore
				}
			});
		};
		try {
			const r = await runStructuralRecon({ cwd: dir, targetPaths: ["sub/a.ts"] });
			assert.ok(!r.signatures.some((s) => s.name === "SWAP_LEAKED"), JSON.stringify(r.signatures));
		} finally {
			reconTestHooks.beforeOpen = undefined;
		}
	});
});

describe("R2-5 build launcher always has a check that resolves from the execution cwd", () => {
	test("subdir cwd: check is anchored to the repo root (never a bare ./scripts/check.sh that doesn't exist there)", async () => {
		const dir = makeRepo({ "README.md": "x\n", "scripts/check.sh": "#!/bin/sh\nexit 0\n", "pkg/sub/x.ts": "export const X = 1;\n" });
		fs.chmodSync(path.join(dir, "scripts/check.sh"), 0o755);
		const sub = path.join(dir, "pkg/sub");
		const cmd = inferCheckCommand(sub, dir);
		assert.ok(cmd && cmd.startsWith("cd '") && cmd.endsWith("&& ./scripts/check.sh"), cmd);
		// it actually runs from the execution cwd
		execFileSync("sh", ["-c", cmd as string], { cwd: sub });
		assert.equal(inferCheckCommand(dir, dir), "./scripts/check.sh");
		assert.equal(inferCheckCommand(sub), undefined, "no root hint → nothing inferred, not a broken path");
		// launcher from the subdir
		const ui = scriptedUi([LAUNCH_OPTION]);
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: sub, ui }, { seed: { mode: "build_review", task: "t" } });
		assert.equal(r.kind, "launch");
		if (r.kind !== "launch") return;
		assert.equal(r.input.checkCommand, cmd);
		execFileSync("sh", ["-c", r.input.checkCommand as string], { cwd: r.input.cwd });
		// quoting survives a root path containing a single quote
		assert.equal(execFileSync("sh", ["-c", `printf %s ${(await import("../extensions/pi-factory/ui/launcher.ts")).shQuote("it's")}`], { encoding: "utf8" }), "it's");
	});

	test("no check inferable → build asks for one; empty → solo; Esc → solo; given → used", async () => {
		const dir = makeRepo({ "README.md": "x\n" });
		const seed = { mode: "build_review" as const, task: "t" };
		const ask = scriptedUi([LAUNCH_OPTION], ["make test"]);
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: ask }, { seed });
		assert.match(ask.inputs[0].title, /No check command found/);
		assert.equal(r.kind === "launch" && r.input.checkCommand, "make test");
		const empty = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: scriptedUi([LAUNCH_OPTION], [""]) }, { seed });
		assert.deepEqual(empty, { kind: "solo", reason: "build_review requires a mechanical check command" });
		const esc = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: scriptedUi([LAUNCH_OPTION], [undefined]) }, { seed });
		assert.deepEqual(esc, { kind: "solo", reason: "cancelled" });
		// switch-mode path with blank check reply and nothing inferable also asks
		const sw = scriptedUi([SWITCH_MODE_OPTION], ["src/", "", "make check", "Build it"]);
		const r2 = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui: sw });
		assert.equal(r2.kind === "launch" && r2.input.checkCommand, "make check");
	});
});

describe("R2-6 slash-command notes are preserved verbatim", async () => {
	const { parseFactoryArgs } = await import("../extensions/pi-factory/index.ts");

	test("parseFactoryArgs consumes only the subcommand and one separator", () => {
		assert.deepEqual(parseFactoryArgs(""), { sub: "", payload: "" });
		assert.deepEqual(parseFactoryArgs("   "), { sub: "", payload: "" });
		assert.deepEqual(parseFactoryArgs("review"), { sub: "review", payload: "" });
		assert.deepEqual(parseFactoryArgs("review x"), { sub: "review", payload: "x" });
		assert.deepEqual(parseFactoryArgs("review   indented notes  \n  line2  "), { sub: "review", payload: "  indented notes  \n  line2  " });
		assert.deepEqual(parseFactoryArgs("build\n\tcode block\n"), { sub: "build", payload: "\tcode block\n" });
		assert.deepEqual(parseFactoryArgs("surface framed"), { sub: "surface", payload: "framed" });
	});

	test("/factory review and /factory build store the exact payload as packet.verbatimPrompt", async () => {
		for (const [sub, payload] of [
			["review", "  keep my   indentation and trailing spaces   "],
			["build", "\tStep 1\n\t  Step 2  \n"],
			["launch", " leading space task "],
		] as const) {
			const runner = new RecordingRunner();
			const dir = launchRepo({ "src/a.ts": "export const A = 1;\n" });
			const h = harness(runner, { cwd: dir, selects: [LAUNCH_OPTION] });
			await h.command(`${sub} ${payload}`);
			await h.waitSent();
			const runId = (h.sent[0].msg.details as { runId: string }).runId;
			const runDir = (h.sent[0].msg.details as { runDir: string }).runDir;
			assert.ok(runId && runDir);
			const packet = JSON.parse(fs.readFileSync(path.join(runDir, "packet.json"), "utf8")) as { verbatimPrompt: string };
			assert.equal(packet.verbatimPrompt, payload, `${sub}: exact equality`);
			h.shutdown();
		}
	});
});

describe("R2-7 no run (or child) starts after session_shutdown", () => {
	test("/factory launch: shutdown while the modal is open → modal aborted, nothing spawned", { timeout: 4000 }, async () => {
		const runner = new RecordingRunner();
		const dir = launchRepo({ "src/a.ts": "export const A = 1;\n" });
		const h = harness(runner, { cwd: dir });
		let sawSignal: AbortSignal | undefined;
		let resolveSelect: ((v: string | undefined) => void) | undefined;
		h.ui.select = (title, options, opts?: { signal?: AbortSignal }) => {
			h.ui.selects.push({ title, options });
			sawSignal = opts?.signal;
			return new Promise((r) => {
				resolveSelect = r;
			});
		};
		const p = h.command("launch");
		try {
			const t0 = Date.now();
			while (!sawSignal && Date.now() - t0 < 1500) await tick(10);
			assert.ok(sawSignal, "the modal receives a session-lifetime AbortSignal");
			h.shutdown();
			assert.equal(sawSignal.aborted, true, "session_shutdown aborts the in-flight modal");
			resolveSelect?.(LAUNCH_OPTION); // a UI that ignores the signal still cannot launch
			resolveSelect = undefined;
			await p;
			await tick(100);
			assert.equal(runner.prompts.length, 0, "no child spawned");
			assert.equal(h.sent.length, 0);
		} finally {
			resolveSelect?.(undefined);
			h.shutdown();
			await p.catch(() => {});
		}
	});

	test("factory_propose: shutdown during recon (before the modal) → nothing spawned", async () => {
		const runner = new RecordingRunner();
		const dir = launchRepo({ "src/a.ts": "export const A = 1;\n" });
		const h = harness(runner, { cwd: dir, selects: [LAUNCH_OPTION] });
		const p = h.propose({ recommendedRecipe: "review_only", task: "t", reason: "r", estimatedTax: "x" });
		h.shutdown(); // synchronously, while recon is still awaiting git
		const r = await p;
		assert.notEqual(r.details.decision, "launched");
		await tick(100);
		assert.equal(runner.prompts.length, 0);
	});

	test("a later session_start can launch again (epoch reset)", async () => {
		const runner = new RecordingRunner();
		const dir = launchRepo({});
		const h = harness(runner, { cwd: dir, selects: [LAUNCH_OPTION] });
		h.shutdown();
		const r0 = await h.propose({ recommendedRecipe: "review_only", task: "t", reason: "r", estimatedTax: "x" });
		assert.equal(r0.details.decision, "solo", "disposed session never opens a modal");
		assert.equal(h.ui.selects.length, 0);
		h.shutdown();
	});
});

describe("R2-8 untrusted text is terminal-sanitised before any UI surface", async () => {
	const { sanitizeLine, sanitizeText, hasTerminalControls } = await import("../extensions/pi-factory/sanitize.ts");
	const { bannerTitle, unsafeSeedFields } = await import("../extensions/pi-factory/ui/launcher.ts");
	const NASTY = [
		"\x1b[2K\x1b[1A",
		"\x1b]8;;http://evil\x07link\x1b]8;;\x07",
		"\x1b]0;title\x1b\\",
		"\x9b31m",
		"\x9d0;osc8bit\x9c",
		"\x1bP+q\x1b\\",
		"\r",
		"\u202e",
		"\u200b",
		"\x00\x07\x08\x7f",
	];
	const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u200b-\u200f]/;

	test("sanitizers remove ANSI/OSC/DCS/C1/bidi/zero-width; hasTerminalControls detects them", () => {
		for (const n of NASTY) {
			assert.ok(hasTerminalControls(`a${n}b`), JSON.stringify(n));
			assert.ok(!CONTROL_RE.test(sanitizeLine(`a${n}b`)), JSON.stringify(sanitizeLine(`a${n}b`)));
			assert.ok(!CONTROL_RE.test(sanitizeText(`a${n}b\nc`).replace(/\n/g, "")));
		}
		assert.equal(sanitizeLine("\x1b[31mred\x1b[0m text"), "red text");
		assert.equal(sanitizeText("l1\nl2"), "l1\nl2");
		assert.ok(!hasTerminalControls("plain ascii — and unicode ⇄ ✓"));
	});

	test("banner: every untrusted field is sanitised (tax, reason, task, branch)", () => {
		const recon = { isGit: true, root: "/r", branch: "evil\x1b[2K\rmain", head: "abc", dirtyPaths: ["a.ts"], changedPaths: [], files: [], skipped: [], signatures: [], contextCard: "", durationMs: 1 };
		const seed = { estimatedTax: "~1x\x1b[1A\x1b[2K", reason: "ok\u202espoof", task: "do\x1b]8;;http://x\x07it\x1b]8;;\x07" };
		const title = bannerTitle({ mode: "review_only", lenses: ["correctness"], owns: [], fileCount: 1, summary: `x · ${recon.branch}` }, seed);
		for (const line of title.split("\n")) assert.ok(!CONTROL_RE.test(line), JSON.stringify(line));
		assert.match(title, /Task: doit/);
	});

	test("executable/policy fields with controls are refused before any modal; benign ones launch", async () => {
		assert.deepEqual(unsafeSeedFields({ checkCommand: "npm test\r\x1b[2Kecho safe", owns: ["src/\x1b[8m"], lenses: ["ok"], builderModel: "m\u202e" }), ["checkCommand", "builderModel", "owns"]);
		const runner = new RecordingRunner();
		const h = harness(runner, { cwd: launchRepo({}), selects: [LAUNCH_OPTION] });
		const r = await h.propose({ recommendedRecipe: "build_review", task: "t", reason: "r", estimatedTax: "x", owns: ["src/"], checkCommand: "true\r\x1b[2K./scripts/check.sh" });
		assert.equal(r.details.decision, "solo");
		assert.match(String(r.details.reason), /checkCommand/);
		assert.equal(h.ui.selects.length, 0, "no confirmation modal for a spoofable command");
		assert.ok(!CONTROL_RE.test(r.content[0].text));
		h.shutdown();
	});

	test("banner shows the exact check/owns/builder that will run; recon dirty paths with controls never become owns", async () => {
		const dir = launchRepo({});
		writeFiles(dir, { "weird\x1b[31m/x.ts": "export const W = 1;\n", "src/ok.ts": "export const O = 1;\n" });
		const ui = scriptedUi([LAUNCH_OPTION]);
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui }, { seed: { mode: "build_review", task: "t", builderModel: "cpro/claude-opus-5-5" } });
		assert.equal(r.kind, "launch");
		if (r.kind !== "launch") return;
		const title = ui.selects[0].title;
		assert.ok(!CONTROL_RE.test(title.replace(/\n/g, "")));
		assert.ok(title.includes(`check ${r.input.checkCommand}`), title);
		assert.ok(title.includes(`owns ${(r.input.owns ?? []).join(",")}`), title);
		assert.ok(title.includes("builder cpro/claude-opus-5-5"));
		assert.ok(!(r.input.owns ?? []).some((o) => hasTerminalControls(o)));
	});

	test("notify / steer / status text never carries terminal controls from run state", async () => {
		const runner = new RecordingRunner(() => "Verdict: REQUEST_CHANGES\n- [P1] `src/a.ts:1` — evil\x1b]0;pwned\x07title\x1b[2K");
		const dir = launchRepo({ "src/a.ts": "export const A = 1;\n" });
		const h = harness(runner, { cwd: dir, selects: [LAUNCH_OPTION] });
		await h.command("review check \x1b[31mred\x1b[0m");
		await h.waitSent();
		assert.ok(!/\x1b|\x07/.test(h.sent[0].msg.content), JSON.stringify(h.sent[0].msg.content));
		await h.command("status");
		for (const n of h.ui.notes) assert.ok(!/\x1b|\x07/.test(n.msg), JSON.stringify(n.msg));
		h.shutdown();
	});

	test("widget strips C1/bidi controls in activity and model; banner preserves double spaces in checkCommand; clean-tree review pins target & auto-defaults HEAD~1 with contextCard", async () => {
		const { renderFactoryWidget } = await import("../extensions/pi-factory/ui/widget.ts");
		const plainTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t };
		const fakeState: any = {
			runId: "r1",
			repoSlug: "p",
			mode: "review_only",
			cwd: "/tmp",
			status: "running",
			phase: "review",
			round: 1,
			maxRepairs: 0,
			startedAt: 0,
			seats: [
				{
					id: "reviewer-0",
					role: "reviewer",
					label: "sec\x9b31m",
					lens: "security",
					model: "cpro/opus\u202e\x9d0;evil\x9c",
					family: "anthropic",
					status: "working",
					round: 1,
					turn: 1,
					activity: "bash \x9b2K\u202esecret",
					epistemic: "Audit · running",
					totalTokens: 100,
					cost: 0,
				},
			],
			openFindings: [],
			notes: [],
		};
		const wlines = renderFactoryWidget(fakeState, 100, plainTheme, { view: "drawer", surface: "topbar", now: 1000 });
		for (const l of wlines) assert.ok(!CONTROL_RE.test(l), JSON.stringify(l));

		// Double spaces inside quoted checkCommand preserved in bannerTitle
		const dir = launchRepo({ "src/a.ts": "export const A = 1;\n" });
		const ui = scriptedUi([LAUNCH_OPTION]);
		const r = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: dir, ui }, { seed: { mode: "build_review", task: "t", checkCommand: 'node -e "a  b"' } });
		assert.equal(r.kind, "launch");
		assert.ok(ui.selects[0].title.includes('check node -e "a  b"'), ui.selects[0].title);

		// Clean two-commit repo: (1) review_only WITH explicit contextCard still reviews HEAD~1..HEAD; (2) pinned reviewTarget ignores later dirty drift
		const twoCommit = launchRepo({});
		writeFiles(twoCommit, { "src/second.ts": "export const SECOND = 42;\n" });
		const { execFileSync } = await import("node:child_process");
		execFileSync("git", ["add", "-A"], { cwd: twoCommit });
		execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "second"], { cwd: twoCommit });

		const recRunner = new RecordingRunner();
		const { FactoryEngine } = await import("../extensions/pi-factory/engine.ts");
		const res1 = await new FactoryEngine({ runner: recRunner }, { mode: "review_only", task: "check commit", contextCard: "session decision card", cwd: twoCommit }).run();
		assert.equal(res1.status, "verified");
		assert.match(recRunner.prompts[0].prompt, /\+export const SECOND = 42;/);

		const ui2 = scriptedUi([LAUNCH_OPTION]);
		const aligned = await alignAndBuildRunInput({ mode: "tui", hasUI: true, cwd: twoCommit, ui: ui2 }, { seed: { mode: "review_only", task: "pinned" } });
		assert.equal(aligned.kind, "launch");
		if (aligned.kind === "launch") {
			// Mutate worktree AFTER confirmation modal: pinned reviewBase..reviewTarget still reviews ONLY the confirmed commit
			writeFiles(twoCommit, { "src/drift.ts": "export const UNCONFIRMED_DRIFT = 999;\n" });
			const rec2 = new RecordingRunner();
			await new FactoryEngine({ runner: rec2 }, aligned.input).run();
			assert.match(rec2.prompts[0].prompt, /\+export const SECOND = 42;/);
			assert.doesNotMatch(rec2.prompts[0].prompt, /UNCONFIRMED_DRIFT/);
		}
	});
});
